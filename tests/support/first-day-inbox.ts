import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect } from "@playwright/test";

async function stopped(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGTERM");
  await ended;
}

/** The CI native mail stand-in, or the checked `open-workspace-mail` binary that a local test installation provisions. */
export async function firstDayInbox() {
  if (process.env.WORKSPACE_TEST_NATIVE_MAIL !== "1") {
    const secret = randomUUID();
    const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
      env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
    });
    const output = createInterface({ input: child.stdout! });
    try {
      const [line] = await Promise.race([
        once(output, "line"),
        once(child, "exit").then(() => { throw new Error("The native mail stand-in stopped before announcing its address."); }),
      ]);
      const url = /(http:\/\/\S+)/.exec(line)?.[1];
      if (!url) throw new Error("The native mail stand-in did not announce its address.");
      return { url, secret, stop: () => stopped(child) };
    } catch (error) {
      await stopped(child);
      throw error;
    } finally {
      output.close();
    }
  }
  const { addMailTest, startMailTest } = await import("../../apps/server/bin/mail.mjs");
  const { nativeClient } = await import("../../modules/mail/server/providers/native.ts");
  const data = await mkdtemp(join(tmpdir(), "workspace-browser-inbox-"));
  let service: ChildProcess | undefined;
  try {
    const local = await addMailTest({ data, log() {} });
    const child = (await startMailTest(data, {})) as ChildProcess | undefined;
    if (!child) throw new Error("The local test mailbox did not start.");
    service = child;
    const url = local.endpoint;
    const client = nativeClient({ url, secret: local.secret });
    await expect.poll(() => client.domains().then(() => true, () => false), { timeout: 30_000 }).toBe(true);
    return { url, secret: local.secret, async stop() {
      try { await stopped(child); } finally { await rm(data, { recursive: true, force: true }); }
    } };
  } catch (error) {
    if (service) await stopped(service);
    await rm(data, { recursive: true, force: true });
    throw error;
  }
}
