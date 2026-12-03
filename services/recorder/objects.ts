import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import type { RecorderObject } from "@open-workspace/core/recorder-service";

export function recorderObjects(ffprobe: string) {
  async function probe(path: string, mediaType: string): Promise<{ playable: boolean; durationMs: number }> {
    return new Promise((resolve) => {
      const child = spawn(ffprobe, ["-v", "error", "-protocol_whitelist", "file", ...(mediaType === "audio/ogg" ? ["-f", "ogg"] : []), "-show_entries", "format=duration:stream=codec_type", "-of", "json", path], { stdio: ["ignore", "pipe", "ignore"] });
      const parts: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => parts.push(chunk));
      child.once("error", () => resolve({ playable: false, durationMs: 0 }));
      child.once("exit", (code) => {
        try {
          const found = JSON.parse(Buffer.concat(parts).toString()) as { format?: { duration?: string }; streams?: unknown[] };
          const durationMs = Math.round(Number(found.format?.duration ?? 0) * 1000);
          resolve({ playable: code === 0 && (found.streams?.length ?? 0) > 0 && durationMs > 0, durationMs });
        } catch { resolve({ playable: false, durationMs: 0 }); }
      });
    });
  }
  async function objectOf(folder: string, name: string, mediaType: string): Promise<RecorderObject> {
    const path = join(folder, name);
    const { playable, durationMs } = await probe(path, mediaType);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(path)) { hash.update(chunk as Buffer); size += (chunk as Buffer).length; }
    return { name, mediaType, size, sha256: hash.digest("hex"), durationMs, playable };
  }
  return objectOf;
}
