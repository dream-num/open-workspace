import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const command = promisify(execFile);

/** Native process and the unguessable per-run segment list on its command line. Never stop a process by PID alone. */
export interface CaptureWriter { pid: number; owner: number; token: string; directory?: string }

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

async function processArguments(pid: number): Promise<{ parent: number; argv: string[] | string } | undefined> {
  if (!alive(pid)) return;
  try {
    if (process.platform === "linux") {
      const [cmdline, status] = await Promise.all([readFile(`/proc/${pid}/cmdline`, "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
      const [state, parent] = status.slice(status.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") return;
      return { parent: Number(parent), argv: cmdline.split("\u0000") };
    }
    if (process.platform === "win32") {
      const script = `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object ParentProcessId,CommandLine | ConvertTo-Json -Compress`;
      const { stdout } = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 5000 });
      if (!stdout.trim()) return;
      const processInfo = JSON.parse(stdout);
      if (typeof processInfo.CommandLine !== "string") throw new Error("The previous encoder identity is unavailable.");
      return { parent: Number(processInfo.ParentProcessId), argv: processInfo.CommandLine };
    }
    const { stdout } = await command("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], { timeout: 5000 });
    const row = /^\s*(\d+)\s+(.+?)\s*$/.exec(stdout);
    if (row) return { parent: Number(row[1]), argv: row[2] };
    throw new Error("The previous encoder identity is unavailable.");
  } catch (error) {
    if (alive(pid)) throw error;
  }
}

/** A previously acknowledged writer must have left both its ports and files before recovered media is probed. */
export async function fenceWriter(writer: CaptureWriter, list: string, output: string) {
  if (!Number.isSafeInteger(writer.pid) || writer.pid <= 1 || !Number.isSafeInteger(writer.owner) || writer.owner <= 0) throw new Error("Invalid capture writer.");
  const matches = async () => {
    const process = await processArguments(writer.pid);
    if (!process || !process.argv.includes(list) || !process.argv.includes(output)) return false;
    if (process.parent === writer.owner && alive(writer.owner)) throw new Error("This capture still has a running recorder.");
    return true;
  };
  if (!await matches()) return;
  try { process.kill(writer.pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!await matches()) return;
    await delay(50);
  }
  throw new Error("The previous capture writer is still running.");
}
