import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { speakerTurns, superviseSpeakerModel } from "../diarization.ts";

if (!isMainThread) {
  await writeFile(join(workerData.directory, "pid"), String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  parentPort!.postMessage([]);
} else if (process.argv[2] === "--speaker-turns") {
  await superviseSpeakerModel(new URL(import.meta.url), process.argv[3]);
} else {
  const stop = new AbortController();
  process.once("disconnect", () => stop.abort());
  const running = speakerTurns(new URL(import.meta.url), process.argv[2], new Float32Array(16), stop.signal);
  process.send!("ready");
  await running.catch(error => { if (!stop.signal.aborted) throw error; });
}
