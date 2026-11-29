import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import sherpa from "sherpa-onnx-node";

const rate = 16_000;
export const model = "sherpa-whisper-tiny.en";

export interface SpeechSegment { start: number; end: number; text: string }
export interface Recognition { text: string; language: string; duration: number; segments: SpeechSegment[] }
export type Recognize = (file: File, signal: AbortSignal) => Promise<Recognition>;

/** A fixed input demuxer and pipe-only source keep uploaded recordings self-contained. */
async function samplesOf(file: File, ffmpeg: string, signal: AbortSignal) {
  const bytes = Buffer.from(await file.arrayBuffer());
  let format: string;
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") format = "wav";
  else if (bytes.toString("ascii", 0, 4) === "OggS") format = "ogg";
  else if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) format = "matroska";
  else if (bytes.toString("ascii", 4, 8) === "ftyp") format = "mov";
  else throw new Error("Unsupported recording.");
  signal.throwIfAborted();
  const pcm = await new Promise<Buffer>((resolve, reject) => {
    // Ordinary MP4 files store their sample table at the end. FFmpeg's temporary seek cache only reads our input pipe.
    const input = format === "mov" ? ["-protocol_whitelist", "cache,pipe", "-read_ahead_limit", "-1", "-enable_drefs", "0", "-f", "mov", "-i", "cache:pipe:0"]
      : ["-protocol_whitelist", "pipe", "-f", format, "-i", "pipe:0"];
    const proc = execFile(ffmpeg, ["-nostdin", "-v", "error", "-xerror", ...input,
      "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1"],
    { encoding: "buffer", maxBuffer: rate * 2 * 1800, timeout: 120_000, signal, killSignal: "SIGKILL" },
    (error, result) => error ? reject(new Error("The recording could not be decoded within the service limits.")) : resolve(result));
    // FFmpeg may decline a recording before its input is exhausted. Its exit status reports the failure.
    proc.stdin?.on("error", () => {});
    proc.stdin?.end(bytes);
  });
  if (!pcm.length || pcm.length % 2) throw new Error("The recording has no playable audio.");
  return Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
}

export async function whisper(directory: string, ffmpeg: string): Promise<Recognize> {
  const encoder = join(directory, "tiny.en-encoder.int8.onnx");
  const decoder = join(directory, "tiny.en-decoder.int8.onnx");
  const tokens = join(directory, "tiny.en-tokens.txt");
  await Promise.all([encoder, decoder, tokens].map(file => access(file)));
  const engine = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: { whisper: { encoder, decoder, enableSegmentTimestamps: 1 }, tokens, numThreads: 2, provider: "cpu" },
  });
  return async (file, signal) => {
    const samples = await samplesOf(file, ffmpeg, signal);
    const segments: SpeechSegment[] = [];
    const texts: string[] = [];
    // Upstream Whisper discards audio after 29.5 seconds per decode. Prefer a quiet gap in the last four seconds.
    for (let at = 0; at < samples.length;) {
      signal.throwIfAborted();
      let end = Math.min(at + 28 * rate, samples.length);
      if (end < samples.length) {
        let quietest = Infinity;
        for (let i = end - 4 * rate; i < at + 28 * rate; i += 320) {
          let energy = 0;
          for (let j = i; j < i + 320; j++) energy += samples[j] * samples[j];
          if (energy < quietest) { quietest = energy; end = i + 160; }
        }
      }
      // The model may anchor its first word at the beginning of a digitally silent lead-in.
      let begin = at, last = end;
      while (begin < last && Math.abs(samples[begin]) <= 1 / 32768) begin++;
      while (last > begin && Math.abs(samples[last - 1]) <= 1 / 32768) last--;
      at = end;
      if (begin === last) continue;
      const stream = engine.createStream();
      stream.acceptWaveform({ sampleRate: rate, samples: samples.subarray(begin, last) });
      const result = await engine.decodeAsync(stream);
      const text = result.text.trim();
      if (text) texts.push(text);
      const labels: string[] = result.segment_texts ?? [];
      for (const [i, label] of labels.entries()) {
        const start = result.segment_timestamps[i];
        const stop = Math.min((last - begin) / rate, start + result.segment_durations[i]);
        if (label.trim() && Number.isFinite(start) && Number.isFinite(stop) && start >= 0 && stop > start) {
          segments.push({ start: begin / rate + start, end: begin / rate + stop, text: label.trim() });
        }
      }
    }
    return { text: texts.join(" "), language: "en", duration: samples.length / rate, segments };
  };
}
