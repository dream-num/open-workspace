import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { cpus } from "node:os";

// Sample all logical cores, including unrelated work on the generator host.
export function cpuTime() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.sys + times.nice + times.irq;
  }
  return { idle, total };
}

export function idleFraction(first: ReturnType<typeof cpuTime>, last: ReturnType<typeof cpuTime>) {
  return (last.idle - first.idle) / (last.total - first.total);
}

export function workers() {
  const ticks = process.platform === "linux" ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })) : 0;
  return execFileSync("ps", ["-Ao", "pid=,ppid=,time=,rss=,comm="], { encoding: "utf8" }).split("\n").flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+([\d:.\-]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!row || Number(row[2]) !== process.pid) return [];
    // Linux truncates ps comm to 15 bytes. Read the executable of this process’s children.
    let executable = row[5];
    if (process.platform === "linux") {
      try { executable = readlinkSync(`/proc/${row[1]}/exe`); } catch { return []; }
    }
    if (!executable.endsWith("mediasoup-worker")) return [];
    let seconds = row[3].split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
    if (ticks) {
      const stat = readFileSync(`/proc/${row[1]}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      seconds = (Number(fields[11]) + Number(fields[12])) / ticks;
    }
    return [{ pid: Number(row[1]), seconds, rssKiB: Number(row[4]) }];
  });
}

/** Take only CPU counters and parent links. Do not persist process identities or command lines. */
export function processSnapshot(read = () => execFileSync("ps", ["-Ao", "pid=,ppid=,time="], { encoding: "utf8" }),
  root = process.pid, clock = () => performance.now()) {
  const counters = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const line of read().split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?([\d:.]+)\s*$/.exec(line);
    if (!row) continue;
    const pid = Number(row[1]), parent = Number(row[2]);
    const seconds = Number(row[3] ?? 0) * 86400 + row[4].split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
    if (!Number.isFinite(seconds)) continue;
    counters.set(pid, seconds);
    const list = children.get(parent) ?? [];
    list.push(pid);
    children.set(parent, list);
  }
  const own = new Set([root]);
  for (const pid of own) for (const child of children.get(pid) ?? []) own.add(child);
  return { at: clock(), counters, own };
}

/** Only processes present in the same group at both ends are comparable. */
export function processCores(start: ReturnType<typeof processSnapshot>, end: ReturnType<typeof processSnapshot>) {
  if (end.at <= start.at) return;
  let drill = 0, outside = 0;
  for (const [pid, seconds] of end.counters) {
    const before = start.counters.get(pid);
    if (before === undefined || seconds < before || start.own.has(pid) !== end.own.has(pid)) continue;
    if (end.own.has(pid)) drill += seconds - before;
    else outside += seconds - before;
  }
  const cores = (seconds: number) => Number((1000 * seconds / (end.at - start.at)).toFixed(2));
  return { drill: cores(drill), outside: cores(outside) };
}
