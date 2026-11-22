import { fork } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Timing } from "./chat-load-stages.mts";
import type { TestContext } from "node:test";

export async function startReleaseApi(context: TestContext, env: Record<string, string>, temporary?: string) {
  const traced = process.env.CHAT_LOAD_TRACE === "1";
  const child = fork(resolve("apps/api/src/main.ts"), [], {
    execArgv: ["--experimental-strip-types", ...(traced ? ["--import", resolve("tests/perf/chat-load-process-trace.mts")] : [])],
    env: { PATH: process.env.PATH, LANG: process.env.LANG, HOME: process.env.HOME, ...env },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errorText = "";
  child.stderr!.on("data", chunk => { errorText = (errorText + chunk).slice(-2048); });
  const closed = once(child, "exit");
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
      try { await closed; } finally { clearTimeout(force); }
    }
    if (temporary) await rm(temporary, { recursive: true, force: true });
  });
  await new Promise<void>((ready, reject) => {
    const wait = setTimeout(() => reject(new Error("Release API did not become ready")), 60_000);
    child.on("message", message => { if (message === "ready") { clearTimeout(wait); ready(); } });
    closed.then(([code]) => { clearTimeout(wait); reject(new Error("Release API exited " + code + ": " + errorText)); }, reject);
  });
  return {
    async timings(): Promise<Map<string, Timing> | undefined> {
      if (!traced) return;
      const response = once(child, "message", { signal: AbortSignal.timeout(10_000) });
      child.send("cat27-timings");
      const [message] = await response;
      if (message.type !== "cat27-timings") throw new Error("Release API returned an unexpected timing message");
      return new Map(message.entries);
    },
  };
}
