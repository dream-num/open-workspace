import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { chatPlatformCapabilities as ops } from "@open-workspace/core/chat-platform-installations";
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
      const saved = await ws.capability(ops.update.id, { id: made.body.installation.id, botToken: "fixture-token", signingSecret: "fixture-signing" }, who);
      assert.equal(saved.body.botUserId, "test-bot");
      assert.equal(saved.body.state, "active");
      assert.equal((await ws.capability(ops.create.id, { platform: "slack", installation: "test-team" }, who)).status, 503);
    }
    const seed = await ws.call("POST", "/workspace-api/testing/chat-platform-link",
      { hash: createHash("sha256").update("fixture address").digest("hex"), installation: made.body.installation?.id ?? "missing" }, who);
    assert.equal(seed.status, testing ? 200 : 404);
  }
});
