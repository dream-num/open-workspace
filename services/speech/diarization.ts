import { fork } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import sherpa from "sherpa-onnx-node";
import type { SpeechSegment } from "./recognizer.ts";

const segmentation = "speaker-segmentation.onnx", embedding = "speaker-embedding.onnx";
interface Turn { start: number; end: number; speaker: number }

export async function hasDiarization(directory: string) {
  const files = await readdir(directory);
  if (files.includes(segmentation) !== files.includes(embedding)) throw new Error("Install both speaker models or remove both.");
  return files.includes(segmentation);
}

/** Isolate the synchronous native call so cancellation can stop processing the microphone immediately. */
export function speakerTurns(entry: URL, directory: string, samples: Float32Array, signal: AbortSignal): Promise<Turn[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(entry), ["--speaker-turns", directory], { execArgv: [], serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"], signal, killSignal: "SIGKILL" });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("The speaker service stopped before returning its estimates.")));
    child.once("message", turns => resolve(turns as Turn[]));
    child.send(samples, error => { if (error) reject(error); });
  });
}

/** Keep IPC responsive while the native worker is busy, including when the calling service is terminated by its host. */
export async function superviseSpeakerModel(entry: URL, directory: string) {
  if (!process.send) throw new Error("The speaker worker requires its service connection.");
  const disconnected = () => { process.kill(process.pid, "SIGKILL"); };
  process.once("disconnect", disconnected);
  const [samples] = await once(process, "message") as [Float32Array<ArrayBuffer>];
  const worker = new Worker(entry, { workerData: { directory, samples }, transferList: [samples.buffer] });
  const [turns] = await Promise.race([once(worker, "message"), once(worker, "exit").then(() => {
    throw new Error("Speaker inference ended without estimates.");
  })]);
  await new Promise<void>((resolve, reject) => process.send!(turns, (error: Error | null) => error ? reject(error) : resolve()));
  process.off("disconnect", disconnected);
  process.disconnect();
}

export function runSpeakerModel(directory: string, samples: Float32Array): Turn[] {
  const engine = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: join(directory, segmentation) }, numThreads: 1, provider: "cpu" },
    embedding: { model: join(directory, embedding), numThreads: 1, provider: "cpu" },
    clustering: { numClusters: -1, threshold: 0.5 },
  });
  return samples.length ? engine.process(samples) : [];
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
    if (majority && present.every(turn => turn.speaker === majority.speaker)) {
      passage.speaker = "speaker_" + majority.speaker;
    } else if (present.length) {
      // Distinct sequential voices can make attribution uncertain without speaking simultaneously.
      passage.marks = ["uncertainSpeaker"];
      let longest: Turn | undefined;
      for (const turn of present.sort((a, b) => a.start - b.start)) {
        if (longest && turn.start < longest.end && turn.speaker !== longest.speaker) {
          passage.marks = ["overlap", "uncertainSpeaker"];
          break;
        }
        if (!longest || turn.end > longest.end) longest = turn;
      }
    }
  }
}
