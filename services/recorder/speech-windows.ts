import { spawn, type ChildProcess } from "node:child_process";
import { open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { RecorderObject, RecorderTrackResult } from "@open-workspace/core/recorder-service";

const byteLimit = 25_000_000;
const requestLimitMs = 30 * 60_000;
const windowMs = 600_000;
const overlapMs = 30_000;

/** Join the actual subprocess even when its work is cancelled during service shutdown. */
function finished(child: ChildProcess, signal?: AbortSignal) {
  const stop = () => { child.kill("SIGKILL"); };
  return new Promise<boolean>(resolve => {
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    child.once("error", () => undefined); // A failed spawn also emits close.
    child.once("close", code => {
      signal?.removeEventListener("abort", stop);
      resolve(code === 0);
    });
  });
}

async function channelsOf(path: string) {
  const source = await open(path, "r");
  try {
    const bytes = Buffer.alloc(512);
    const { bytesRead } = await source.read(bytes);
    const header = 27 + bytes[26];
    if (bytesRead < header + 19 || bytes.toString("ascii", 0, 4) !== "OggS" || bytes.toString("ascii", header, header + 8) !== "OpusHead") return;
    const channels = bytes[header + 9];
    if (channels === 1 || channels === 2) return channels;
  } finally { await source.close(); }
}

async function writeAt(file: FileHandle, bytes: Buffer, at: number) {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await file.write(bytes, written, bytes.length - written, at + written);
    if (!bytesWritten) throw new Error("Could not write the microphone sample window.");
    written += bytesWritten;
  }
}

/** Keep just the unsubmitted tail and overlap, including when a channel's bitrate required a shorter window. */
async function retainTail(file: FileHandle, drop: number, size: number) {
  const copy = Buffer.alloc(64 * 1024);
  for (let at = drop; at < size;) {
    const { bytesRead } = await file.read(copy, 0, Math.min(copy.length, size - at), at);
    if (!bytesRead) throw new Error("The microphone window ended before its recorded sample count.");
    await writeAt(file, copy.subarray(0, bytesRead), at - drop);
    at += bytesRead;
  }
  await file.truncate(size - drop);
}

/** Decode sequentially once so each cut and overlap uses the original playback clock, even across Ogg seek discontinuities. */
export async function prepareSpeechWindows(ffmpeg: string, folder: string, input: RecorderObject,
  inspect: (folder: string, name: string, mediaType: string) => Promise<RecorderObject>, signal?: AbortSignal): Promise<RecorderTrackResult["speechWindows"]> {
  if (input.mediaType !== "audio/ogg" || (input.size <= byteLimit && input.durationMs <= requestLimitMs)) return;
  signal?.throwIfAborted();
  const source = join(folder, input.name), channels = await channelsOf(source);
  if (!channels) return;
  const bytesPerMs = 48 * channels * 3, scratch = join(folder, input.name + ".speech.pcm");
  const file = await open(scratch, "w+", 0o600);
  const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file", "-f", "ogg", "-i", source, "-map", "0:a:0", "-ar", "48000", "-f", "s24le", "pipe:1"],
    { stdio: ["ignore", "pipe", "ignore"] });
  const ended = finished(child, signal);
  const generated = new Set<string>();
  let complete = false;
  const entries: NonNullable<RecorderTrackResult["speechWindows"]>["entries"] = [];
  let startMs = 0, size = 0, total = 0;
  async function emit() {
    let frames = size / (3 * channels!);
    if (!Number.isSafeInteger(frames) || frames < 1) throw new Error("The decoded microphone did not end on a complete sample.");
    const name = input.name + ".speech." + entries.length + ".flac";
    for (;;) {
      signal?.throwIfAborted();
      const path = join(folder, name);
      generated.add(path);
      const encoder = spawn(ffmpeg, ["-nostdin", "-v", "error", "-y", "-f", "s24le", "-ar", "48000", "-ac", String(channels), "-i", scratch,
        "-af", `atrim=end_sample=${frames}`, "-map_metadata", "-1", "-c:a", "flac", "-compression_level", "3", "-fs", String(byteLimit + 1), path], { stdio: "ignore" });
      if (!await finished(encoder, signal)) throw new Error("Encoding the microphone window failed.");
      const object = await inspect(folder, name, "audio/flac");
      // FFmpeg can stop at -fs before completing a playable FLAC header. Retry that cut at a smaller size.
      if (object.size > byteLimit || (object.durationMs < Math.round(frames / 48) && object.size >= byteLimit - 65536)) {
        frames = Math.floor(frames / 96) * 48;
        if (frames <= overlapMs * 48) throw new Error("The overlapping microphone window exceeds the provider's byte limit.");
        continue;
      }
      if (!object.playable) throw new Error("The prepared microphone window did not decode.");
      if (object.durationMs !== Math.round(frames / 48)) throw new Error("The encoded microphone window changed its duration.");
      entries.push({ startMs, object });
      return frames * 3 * channels!;
    }
  }
  async function advance(bytes: number) {
    const drop = bytes - overlapMs * bytesPerMs;
    await retainTail(file, drop, size);
    size -= drop;
    startMs += drop / bytesPerMs;
  }
  try {
    for await (const chunk of child.stdout) {
      const bytes = Buffer.from(chunk as Uint8Array);
      total += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        if (size === windowMs * bytesPerMs) await advance(await emit());
        const length = Math.min(bytes.length - offset, windowMs * bytesPerMs - size);
        await writeAt(file, bytes.subarray(offset, offset + length), size);
        size += length;
        offset += length;
      }
    }
    if (!await ended || !size) return;
    for (;;) {
      const used = await emit();
      if (used === size) break;
      await advance(used);
    }
    signal?.throwIfAborted();
    complete = true;
    return { durationMs: Math.round(total / bytesPerMs), entries };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
    try { await file.close(); } finally {
      await rm(scratch, { force: true });
      if (!complete) for (const path of generated) await rm(path, { force: true });
    }
  }
}
