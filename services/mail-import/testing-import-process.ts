import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** Start the shipped worker on an isolated port and keep the volume across an actual process failure. */
export async function startImportProcess(options: { port: number; token: string; binary: string; directory: string }) {
  const url = "http://127.0.0.1:" + options.port;
  let child: ChildProcess | undefined;
  async function stop(signal: NodeJS.Signals) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exit = once(child, "exit");
    assert.ok(child.kill(signal));
    const [, why] = await exit;
    if (signal === "SIGKILL") assert.equal(why, signal);
  }
  async function start() {
    const probe = url + "/jobs/" + randomUUID();
    child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
      env: { PATH: process.env.PATH, PORT: String(options.port), WORKSPACE_MAIL_IMPORT_HOST: "127.0.0.1",
        WORKSPACE_MAIL_IMPORT_SECRET: options.token, WORKSPACE_MAIL_IMPORT_BINARY: options.binary, WORKSPACE_MAIL_IMPORT_DATA: options.directory },
      stdio: "ignore",
    });
    await once(child, "spawn");
    const deadline = performance.now() + 10_000;
    try {
      do {
        assert.ok(child.exitCode === null && !child.signalCode, "The native import worker must stay running");
        const response = await fetch(probe, { headers: { authorization: "Bearer " + options.token }, signal: AbortSignal.timeout(500) }).catch(() => undefined);
        if (response?.status === 404 && (await response.json()).error === "not_found") return;
        await wait(20);
      } while (performance.now() < deadline);
      throw new Error("The native import worker did not reach its authenticated control endpoint.");
    } catch (error) {
      await stop("SIGKILL");
      throw error;
    }
  }
  await start();
  return { url, start, crash: () => stop("SIGKILL"), close: () => stop("SIGTERM") };
}
