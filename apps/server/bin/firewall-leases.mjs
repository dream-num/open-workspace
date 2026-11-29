import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const leaseSeconds = 60;

export async function nativeCommand(path, args, { input, timeout = 5000 } = {}) {
  const environment = process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    TEMP: process.env.TEMP, TMP: process.env.TMP, SystemDrive: process.env.SystemDrive,
    PATH: win32.join(process.env.SystemRoot, "System32"),
    PSModulePath: win32.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
  } : { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };
  try {
    const request = execute(path, args, { env: environment, timeout, maxBuffer: 1024 * 1024, windowsHide: true });
    request.child.stdin.on("error", () => { /* An early native refusal also closes stdin. */ });
    request.child.stdin.end(input);
    const answer = await request;
    return { status: 0, stdout: answer.stdout.trim(), stderr: answer.stderr.trim() };
  } catch (error) {
    return { status: error.code ?? error.signal ?? "unknown", timedOut: error.killed === true, stdout: error.stdout?.trim() ?? "", stderr: error.stderr?.trim() ?? "" };
  }
}

/** A native adapter publishes one expiring, uniquely owned selection. A changed selection releases stale ports first. */
export function nativeLeases(backend, { now = Date.now, unique = randomUUID } = {}) {
  const held = new Map();
  async function retire(id) {
    await backend.remove(id, held.get(id).endpoints, held.get(id).expires);
    held.delete(id);
  }
  async function sync(endpoints) {
    const key = JSON.stringify(endpoints);
    for (const [id, entry] of held) if (entry.key !== key) await retire(id);
    if (!endpoints.length) return;
    const previous = [...held.keys()];
    if (previous.some(id => held.get(id).expires > now() + 25_000)) return;
    const id = unique(), expires = now() + leaseSeconds * 1000;
    await backend.add(id, endpoints, expires);
    held.set(id, { key, endpoints, expires });
    for (const old of previous) await retire(old);
  }
  return { sync, clear: () => sync([]) };
}
