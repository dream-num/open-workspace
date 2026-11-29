import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sherpa from "sherpa-onnx-node";
import type { SpeechSegment } from "./recognizer.ts";

const segmentation = "speaker-segmentation.onnx", embedding = "speaker-embedding.onnx";
interface Turn { start: number; end: number; speaker: number }

export async function hasDiarization(directory: string) {
  const files = await readdir(directory);
  if (files.includes(segmentation) !== files.includes(embedding)) throw new Error("Install both speaker models or remove both.");
  return files.includes(segmentation);
}

/** The native clustering call is synchronous. A separate process keeps HTTP cancellation and readiness responsive. */
export function speakerTurns(entry: URL, directory: string, samples: Float32Array, signal: AbortSignal): Promise<Turn[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [fileURLToPath(entry), "--speaker-turns", directory], { signal, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    child.stdin!.on("error", reject);
    child.stdin!.end(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  });
}

export function runSpeakerModel(directory: string) {
  const engine = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: join(directory, segmentation) }, numThreads: 1, provider: "cpu" },
    embedding: { model: join(directory, embedding), numThreads: 1, provider: "cpu" },
    clustering: { numClusters: -1, threshold: 0.5 },
  });
  const input = readFileSync(0);
  const samples = new Float32Array(input.buffer, input.byteOffset, input.byteLength / Float32Array.BYTES_PER_ELEMENT);
  process.stdout.write(JSON.stringify(samples.length ? engine.process(samples) : []));
}

/** Split recognition between distinct, non-overlapping turns, leaving any simultaneous voices in the same window. */
export function speakerChanges(turns: Turn[]): number[] {
  const changes: number[] = [];
  let end = 0, previous: number | undefined;
  for (const turn of turns) {
    if (previous !== undefined && previous !== turn.speaker && end <= turn.start) changes.push((end + turn.start) / 2);
    end = Math.max(end, turn.end);
    previous = turn.speaker;
  }
  return changes;
}

export function labelPassages(segments: SpeechSegment[], turns: Turn[]) {
  for (const passage of segments) {
    const present = turns.filter(turn => turn.start < passage.end && passage.start < turn.end);
    const majority = present.find(turn =>
      Math.min(turn.end, passage.end) - Math.max(turn.start, passage.start) > (passage.end - passage.start) / 2);
    if (majority && present.every(turn => turn.speaker === majority.speaker)) passage.speaker = "speaker_" + majority.speaker;
  }
}
