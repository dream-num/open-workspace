import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RecorderObject, RecorderTrackResult } from "@open-workspace/core/recorder-service";

const run = promisify(execFile);
const byteLimit = 25_000_000;
const requestLimit = 30 * 60_000;
const overlapMs = 30_000;

/** Decode just the bounded source interval into losslessly compressed PCM, keeping its channels and 48 kHz Opus clock. */
export async function prepareSpeechWindows(ffmpeg: string, folder: string, input: RecorderObject,
  inspect: (folder: string, name: string, mediaType: string) => Promise<RecorderObject>): Promise<RecorderTrackResult["speechWindows"]> {
  if (input.mediaType !== "audio/ogg" || (input.size <= byteLimit && input.durationMs <= requestLimit)) return;
  const entries: NonNullable<RecorderTrackResult["speechWindows"]>["entries"] = [];
  let startMs = 0;
  while (startMs < input.durationMs) {
    let length = Math.min(600_000, input.durationMs - startMs);
    const name = input.name + ".speech." + entries.length + ".flac";
    // Let the native decoder settle before the requested sample, then trim on its unmodified PCM clock.
    const seek = Math.max(startMs - 1000, 0);
    const from = (startMs - seek) * 48;
    for (;;) {
      await run(ffmpeg, ["-nostdin", "-v", "error", "-y", "-ss", String(seek / 1000), "-i", join(folder, input.name), "-map", "0:a:0",
        "-af", `atrim=start_sample=${from}:end_sample=${from + length * 48},asetpts=PTS-STARTPTS`, "-map_metadata", "-1",
        "-c:a", "flac", "-sample_fmt", "s32", "-compression_level", "3", "-fs", String(byteLimit + 1), join(folder, name)]);
      const object = await inspect(folder, name, "audio/flac");
      if (!object.playable) return;
      if (object.size > byteLimit) {
        length = Math.floor(length / 2);
        if (length <= overlapMs) return;
        continue;
      }
      // Opus may trim its terminal packet. Only the FLAC sample interval that actually decoded may be offered.
      const last = startMs + length === input.durationMs;
      if (object.durationMs > length || object.durationMs < length - (last ? 120 : 0)) return;
      entries.push({ startMs, object });
      if (last) return { durationMs: startMs + object.durationMs, entries };
      startMs += length - overlapMs;
      break;
    }
  }
}
