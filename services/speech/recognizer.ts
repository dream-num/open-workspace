import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import sherpa from "sherpa-onnx-node";
import { labelPassages, speakerChanges, speakerTurns } from "./diarization.ts";

const rate = 16_000;
export const model = "sherpa-whisper-tiny.en";
export const senseVoiceModel = "sherpa-sensevoice-small-int8";
export const senseVoiceLanguages = new Set(["zh", "en", "ja", "ko", "yue"]);
export type WhisperVariant = "tiny" | "tiny.en";

export async function installedWhisper(directory: string): Promise<WhisperVariant> {
  const files = await readdir(directory);
  return files.includes("tiny.en-encoder.int8.onnx") ? "tiny.en" : "tiny";
}

export async function installedModel(directory: string) {
  const files = await readdir(directory);
  if (files.includes("sensevoice-small-int8.onnx")) {
    if (files.includes("tiny.en-encoder.int8.onnx") || files.includes("tiny-encoder.int8.onnx")) throw new Error("Choose one installed speech model profile.");
    return senseVoiceModel;
  }
  return "sherpa-whisper-" + await installedWhisper(directory);
}

export interface SpeechSegment { start: number; end: number; text: string; language?: string; speaker?: string; marks?: ("overlap" | "uncertainSpeaker")[] }
export interface Recognition { text: string; language: string; duration: number; segments: SpeechSegment[] }
export type Recognize = (file: File, signal: AbortSignal, language?: string) => Promise<Recognition>;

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

export async function whisper(directory: string, ffmpeg: string, variant: WhisperVariant = "tiny.en", speakerEntry?: URL): Promise<Recognize> {
  const encoder = join(directory, variant + "-encoder.int8.onnx");
  const decoder = join(directory, variant + "-decoder.int8.onnx");
  const tokens = join(directory, variant + "-tokens.txt");
  await Promise.all([encoder, decoder, tokens].map(file => access(file)));
  const engine = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: { whisper: { encoder, decoder, task: "transcribe", enableSegmentTimestamps: 1 }, tokens, numThreads: 2, provider: "cpu" },
  });
  return recognizeWindows(engine, variant, directory, ffmpeg, speakerEntry);
}

export async function senseVoice(directory: string, ffmpeg: string, speakerEntry?: URL): Promise<Recognize> {
  const settings = { model: join(directory, "sensevoice-small-int8.onnx"), language: "auto", useInverseTextNormalization: 1 };
  const tokens = join(directory, "sensevoice-tokens.txt");
  await Promise.all([settings.model, tokens].map(path => access(path)));
  const config = { featConfig: { sampleRate: rate, featureDim: 80 }, modelConfig: { senseVoice: settings, tokens, numThreads: 2, provider: "cpu" } };
  const engine = await sherpa.OfflineRecognizer.createAsync(config);
  const recognize = recognizeWindows(engine, "sensevoice", directory, ffmpeg, speakerEntry);
  return (file, signal, hint) => {
    // The service admits one request at a time. SenseVoice reads the language from its model config.
    if (hint && !senseVoiceLanguages.has(hint)) throw new Error("Unsupported SenseVoice language.");
    engine.setConfig({ ...config, modelConfig: { ...config.modelConfig, senseVoice: { ...settings, language: hint ?? "auto" } } });
    return recognize(file, signal, hint);
  };
}

function recognizeWindows(engine: Awaited<ReturnType<typeof sherpa.OfflineRecognizer.createAsync>>, variant: WhisperVariant | "sensevoice",
  directory: string, ffmpeg: string, speakerEntry?: URL): Recognize {
  return async (file, signal, hint) => {
    const samples = await samplesOf(file, ffmpeg, signal);
    const turns = speakerEntry ? await speakerTurns(speakerEntry, directory, samples, signal) : [];
    const changes = speakerChanges(turns).map(seconds => Math.round(seconds * rate));
    let nextChange = 0;
    const segments: SpeechSegment[] = [];
    const texts: string[] = [];
    const languages = new Set<string>();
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
      while (nextChange < changes.length && changes[nextChange] <= at) nextChange++;
      if (nextChange < changes.length) end = Math.min(end, changes[nextChange]);
      // The model may anchor its first word at the beginning of a digitally silent lead-in.
      let begin = at, last = end;
      while (begin < last && Math.abs(samples[begin]) <= 1 / 32768) begin++;
      while (last > begin && Math.abs(samples[last - 1]) <= 1 / 32768) last--;
      if (variant !== "tiny.en" && !hint) {
        // Whisper detects one language per decode. At a sustained pause, detect the next turn independently.
        let quiet = 0;
        for (let i = begin; i < last; i++) {
          quiet = Math.abs(samples[i]) < 0.001 ? quiet + 1 : 0;
          if (quiet === 2 * rate) { end = i + 1; last = end - quiet; break; }
        }
      }
      at = end;
      if (begin >= last) continue;
      const stream = engine.createStream();
      if (hint && variant === "tiny") stream.setOption("language", hint);
      stream.acceptWaveform({ sampleRate: rate, samples: samples.subarray(begin, last) });
      const result = await engine.decodeAsync(stream);
      const text = result.text.trim();
      const detected = variant === "sensevoice" ? /^<\|(en|zh|ja|ko|yue)\|>$/.exec(result.lang ?? "")?.[1] : result.lang;
      const language = variant === "tiny.en" ? "en" : detected || "und";
      if (text) { texts.push(text); languages.add(language); }
      if (variant === "sensevoice") {
        if (!text) continue;
        const cues: number[] = result.timestamps ?? [];
        const length = (last - begin) / rate;
        if (!cues.length || cues.length !== result.tokens?.length || cues.some((time, i) =>
          !Number.isFinite(time) || time < 0 || time >= length || (i > 0 && time < cues[i - 1]))) {
          throw new Error("The speech model returned unusable source timing.");
        }
        // This CTC model emits token onsets only. The passage ends at the measured end of its PCM window.
        segments.push({ start: begin / rate + cues[0], end: last / rate, text, language });
        continue;
      }
      const labels: string[] = result.segment_texts ?? [];
      for (const [i, label] of labels.entries()) {
        const start = result.segment_timestamps[i];
        const stop = Math.min((last - begin) / rate, start + result.segment_durations[i]);
        if (label.trim() && Number.isFinite(start) && Number.isFinite(stop) && start >= 0 && stop > start) {
          segments.push({ start: begin / rate + start, end: begin / rate + stop, text: label.trim(), ...(variant === "tiny" && { language }) });
        }
      }
    }
    if (turns.length) labelPassages(segments, turns);
    return { text: texts.join(" "), language: languages.size > 1 ? "mul" : [...languages][0] ?? "und", duration: samples.length / rate, segments };
  };
}
