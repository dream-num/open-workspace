import { execFile, type ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import type { PictureRefusal } from "@open-workspace/media-contracts/pictures";

/* A process that works on one picture, held to the limits every picture has: its time, and what `passed` measures. */

export interface Held {
  /** When its time is over. */
  until: number;
  signal?: AbortSignal;
  /** Ends it at once, with whatever it started. */
  end(): void;
  /** The limit it has passed by now, asked several times a second. */
  passed(): Promise<PictureRefusal | undefined>;
}

/** Waits for a process to end, or ends it when it passes a limit, which is answered, or when `signal` aborts, which is thrown. */
export function limited(child: ChildProcess, { until, signal, end, passed }: Held) {
  return new Promise<{ code: number | null; ended?: PictureRefusal }>((resolve, reject) => {
    let ended: PictureRefusal | undefined;
    const stop = (reason?: PictureRefusal) => { ended ??= reason; end(); };
    const deadline = setTimeout(() => stop("time"), Math.max(0, until - Date.now()));
    const watch = setInterval(() => void passed().then((reason) => { if (reason) stop(reason); }), 100);
    const abort = () => stop();
    signal?.addEventListener("abort", abort, { once: true });
    const settle = () => {
      clearTimeout(deadline);
      clearInterval(watch);
      signal?.removeEventListener("abort", abort);
    };
    child.once("error", (error) => { settle(); reject(error); });
    child.once("close", (code) => {
      settle();
      if (signal?.aborted) return reject(signal.reason);
      resolve({ code, ended });
    });
    if (signal?.aborted) abort();
  });
}

const PAGE = 4096;
/**
 * The memory a process holds, where the system says: Linux in /proc, macOS through ps. With `group`, what it and
 * everything it started in its process group hold together.
 */
export async function heldBy(pid: number, group = false): Promise<number | undefined> {
  if (process.platform === "linux") {
    if (!group) return Number((await readFile(`/proc/${pid}/statm`, "utf8").catch(() => "")).split(" ")[1]) * PAGE || undefined;
    const held = await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(async (name) => {
      // The program's name, in brackets, may hold spaces: what follows it is the state, the parent and the group.
      const fields = (await readFile(`/proc/${name}/stat`, "utf8").catch(() => "")).split(") ").at(-1)!.split(" ");
      return Number(fields[2]) === pid ? Number(fields[21]) * PAGE : 0;
    }));
    return held.reduce((sum, bytes) => sum + bytes, 0) || undefined;
  }
  if (process.platform !== "darwin") return undefined;
  return new Promise((resolve) => execFile("ps", ["-axo", "pid=,pgid=,rss="], { maxBuffer: 8 * 1024 * 1024 }, (error, out) => {
    const rows = error ? [] : out.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
    resolve(rows.filter((row) => row[group ? 1 : 0] === pid).reduce((sum, row) => sum + row[2] * 1024, 0) || undefined);
  }));
}
