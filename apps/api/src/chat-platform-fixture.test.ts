import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chatPlatformCapabilities as ops } from "@open-workspace/core/chat-platform-installations";
import { platformTaskCapabilities as taskOps } from "@open-workspace/core/chat-platform-runs";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { accountsServer } from "./testing.ts";

test("sqlite: the browser chat platform and link seed are available only on the testing server", async t => {
  for (const testing of [false, true]) {
    const ws = await accountsServer(t, { WORKSPACE_TESTING: testing ? "1" : "0" });
    const who = await ws.person("test-admin", "owner");
    const platforms = await ws.capability(ops.platforms.id, {}, who);
    assert.equal(platforms.status, 200);
    assert.equal(platforms.body.some((entry: { platform: string }) => entry.platform === "test-chat"), testing);
    const made = await ws.capability(ops.create.id, { platform: "test-chat", installation: "test-team" }, who);
    assert.equal(made.status, testing ? 200 : 404);
    if (testing) {
      assert.equal(platforms.body.find((entry: { platform: string }) => entry.platform === "test-chat").supports.links, true);
      const saved = await ws.capability(ops.update.id, { id: made.body.installation.id, credentials: { botToken: "fixture-token", signingSecret: "fixture-signing" } }, who);
      assert.equal(saved.body.botUserId, "test-bot");
      assert.equal(saved.body.state, "active");
      assert.equal((await ws.capability(ops.create.id, { platform: "slack", installation: "test-team" }, who)).status, 503);
    }
    const seed = await ws.call("POST", "/workspace-api/testing/chat-platform-link",
      { hash: createHash("sha256").update("fixture address").digest("hex"), installation: made.body.installation?.id ?? "missing" }, who);
    assert.equal(seed.status, testing ? 200 : 404);
  }
});

for (const testing of [false, true]) test(`sqlite: the private task page module ${testing ? "serves" : "hides"} the browser task fixture`, async t => {
  const directory = await mkdtemp(join(tmpdir(), "platform-task-page-"));
  const database = await openWorkspaceDatabase("sqlite", { directory });
  try {
    const ws = await accountsServer(t, { WORKSPACE_TESTING: testing ? "1" : "0", WORKSPACE_DATA: directory });
    const owner = await ws.person("fixture-owner", "owner");
    const seed = (installation: string) => ws.call("POST", "/workspace-api/testing/chat-platform-task", { installation }, owner);
    assert.equal((await seed("missing")).status, testing ? 409 : 404);
    if (!testing) return;
    const made = await ws.capability(ops.create.id, { platform: "test-chat", installation: "test-task-team", appName: "Monthly reports" }, owner);
    const installation = made.body.installation.id;
    assert.equal((await ws.capability(ops.update.id, { id: installation, credentials: { signingSecret: "fixture-signing", botToken: "fixture-token" } }, owner)).status, 200);
    const first = await seed(installation);
    assert.equal(first.status, 200);
    const view = await ws.capability(taskOps.get.id, first.body, owner);
    assert.deepEqual(view.body, { id: first.body.id, state: "waiting_for_input", platform: "test-chat", installation: "Monthly reports",
      conversation: "fixture-room", mention: "Prepare the monthly summary.", question: "May the agent send the monthly summary to the finance team?",
      ask: "browser-fixture-ask", input: JSON.stringify({ to: "finance@example.com" }, null, 2) });
    assert.equal((await ws.capability(taskOps.answer.id, { ...first.body, ask: "another-ask", allow: true }, owner)).status, 409);
    const answered = await ws.capability(taskOps.answer.id, { ...first.body, ask: view.body.ask, allow: true }, owner);
    assert.equal(answered.body.state, "done");
    assert.equal(answered.body.question, undefined);
    assert.equal(answered.body.ask, undefined);
    assert.equal((await ws.capability(taskOps.answer.id, { ...first.body, ask: view.body.ask, allow: true }, owner)).status, 409);
    const second = await seed(installation);
    assert.equal((await ws.capability(taskOps.cancel.id, second.body, owner)).body.state, "cancelled");
  } finally {
    t.after(async () => { await database.close(); removeTestDirectory(directory); });
  }
});
