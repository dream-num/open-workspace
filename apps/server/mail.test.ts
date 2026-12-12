import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverMailBinary, waitForNativeMailTest } from "./bin/mail.mjs";

/*
 * Native mail launcher & readiness unit tests (E1, MAIL-011; decision 0105).
 * Live `open-workspace-mail` process provisioning lives in `apps/server/mail-native.test.ts`.
 */

test("native: discoverMailBinary honors WORKSPACE_MAIL_BIN and explicit path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workspace-mail-bin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const custom = join(root, "custom-mail-bin");
  await writeFile(custom, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(await discoverMailBinary(undefined, { WORKSPACE_MAIL_BIN: custom, PATH: "" }), custom);
  assert.equal(await discoverMailBinary(custom, { PATH: "" }), custom);
});

test("native: waitForNativeMailTest requires ok=true healthz and detects premature process exit", async (t) => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  let calls = 0;
  const health = await waitForNativeMailTest(
    child,
    { endpoint: "http://127.0.0.1:1", secret: "s" },
    2_000,
    async () => {
      calls++;
      return new Response(JSON.stringify({ ok: calls >= 2, schemaVersion: 845 }), { status: 200 });
    },
    false,
  );
  assert.equal(health.ok, true);
  assert.equal(calls, 2);

  const exitedChild = spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: ["ignore", "ignore", "pipe"] });
  await assert.rejects(
    () => waitForNativeMailTest(exitedChild, { endpoint: "http://127.0.0.1:1", secret: "s" }, 2_000, async () => new Response("{}", { status: 503 }), false),
    /stopped before healthz was ready/,
  );
});

test("native: waitForNativeMailTest rejects unowned loopback listener and reports HTTP status", async (t) => {
  const other = createServer((_req, res) => { res.statusCode = 503; res.end("{}"); });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => new Promise((done) => other.close(() => done(undefined))));
  const { port } = other.address() as { port: number };
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  await assert.rejects(
    () => waitForNativeMailTest(child, { endpoint: `http://127.0.0.1:${port}`, port, secret: "s" }, 450),
    /waiting for the process to own its loopback listener/,
  );
  await assert.rejects(
    () => waitForNativeMailTest(child, { endpoint: `http://127.0.0.1:${port}`, secret: "s" }, 450, globalThis.fetch, false),
    /HTTP 503/,
  );
});
