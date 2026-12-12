import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addMailTest, startMailTest } from "./mail.testing.mjs";
import { discoverMailBinary } from "./bin/mail.mjs";

/*
 * Native `open-workspace-mail` local test provisioning (`ows add mail --test`, decision 0105).
 * Runs automatically when `open-workspace-mail` is built (`pnpm build:engines`) or fetched, and is
 * required when `WORKSPACE_TEST_REQUIRE_MAIL=1` is set in CI.
 */

test("native: add mail --test provisions open-workspace-mail, keeps mail on retry, and starts alongside workspace", {
  timeout: 120_000,
}, async (t) => {
  const bin = await discoverMailBinary();
  if (!bin && !process.env.WORKSPACE_TEST_REQUIRE_MAIL) {
    t.skip("Build services/mail (pnpm build:engines) to exercise native mail startup.");
    return;
  }
  assert.ok(bin, "open-workspace-mail binary should be built in services/mail");

  const root = await mkdtemp(join(tmpdir(), "workspace-mail-native-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); };

  const first = await addMailTest({ data, engine: "native", log });
  assert.equal(first.engine, "native");
  assert.ok(lines.some((line) => line.includes("Made alice@openworkspace.test")));
  assert.ok(lines.some((line) => line.includes("exchanged a message")));
  const file = join(data, "mail", "connection.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(lines.every((line) => !line.includes(first.secret)));

  // Retry keeps existing secrets, endpoint, and accounts without recreating them.
  lines.length = 0;
  const second = await addMailTest({ data, log });
  assert.equal(second.secret, first.secret);
  assert.equal(second.endpoint, first.endpoint);
  assert.ok(!lines.some((line) => line.startsWith("Made")), lines.join("\n"));

  // `startMailTest` starts open-workspace-mail beside the workspace and exports WORKSPACE_MAIL_* env.
  const env: Record<string, string | undefined> = {};
  const child = await startMailTest(data, env);
  assert.ok(child);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  assert.equal(env.WORKSPACE_MAIL_ENGINE, "native");
  assert.equal(env.WORKSPACE_MAIL_ENDPOINT, first.endpoint);
  assert.equal(env.WORKSPACE_MAIL_INTERNAL_SECRET, first.secret);

  const { nativeClient } = await import("@open-workspace/mail-server");
  const client = nativeClient({ url: env.WORKSPACE_MAIL_ENDPOINT!, secret: env.WORKSPACE_MAIL_INTERNAL_SECRET! });
  const health = await client.healthz();
  assert.equal(health.ok, true);
  assert.equal((await client.list("bob@openworkspace.test", 10)).filter((email) => email.subject === "Welcome to Open Workspace mail").length, 2);
  assert.deepEqual((await client.accounts()).map((a) => a.address).sort(), ["alice@openworkspace.test", "bob@openworkspace.test"]);

  // Explicit deployment endpoint skips starting a local managed daemon.
  assert.equal(await startMailTest(data, { WORKSPACE_MAIL_ENDPOINT: "https://mail.example.com" }), undefined);
});
