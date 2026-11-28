import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

/** The CI JMAP fixture, or the same checked Stalwart that a local test installation provisions. */
export async function firstDayInbox() {
  if (process.env.WORKSPACE_TEST_STALWART !== "1") {
    const secret = randomUUID();
    const child = spawn(process.execPath, ["tests/support/jmap-server.mjs"], {
      env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${secret}` }, stdio: ["ignore", "pipe", "inherit"],
    });
    const output = createInterface({ input: child.stdout! });
    try {
      const [line] = await Promise.race([
        once(output, "line"),
        once(child, "exit").then(() => { throw new Error("The JMAP fixture stopped before announcing its address."); }),
      ]);
      const url = /(http:\/\/\S+)/.exec(line)?.[1];
      if (!url) throw new Error("The JMAP fixture did not announce its address.");
      return { url, secret, stop: () => stopped(child) };
    } catch (error) {
      await stopped(child);
      throw error;
    } finally {
      output.close();
    }
  }
  const { addMailTest, releaseUrl, startMailTest, STALWART } = await import("../../apps/server/bin/mail.mjs");
  const data = await mkdtemp(join(tmpdir(), "workspace-browser-inbox-"));
  let service: ChildProcess | undefined;
  try {
    const archive = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;
    const asset = STALWART.assets[`${process.platform}-${process.arch}`];
    const checkedFetch = archive && asset ? async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input) === releaseUrl(STALWART.version, asset.file) ? new Response(await readFile(archive)) : fetch(input, init) : undefined;
    const loadClient = () => import("../../modules/mail/server/providers/stalwart.ts");
    const local = await addMailTest({ data, fetch: checkedFetch, loadClient, log() {} });
    const child = await startMailTest(data, {});
    if (!child) throw new Error("The local test mailbox did not start.");
    service = child;
    const url = `http://127.0.0.1:${local.port}`;
    const client = (await loadClient()).stalwartClient({ url, user: "admin", secret: local.secret });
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
