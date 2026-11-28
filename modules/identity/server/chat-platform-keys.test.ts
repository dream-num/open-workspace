import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatPlatformConnector, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { keysRefreshAfterMs, keysRetryAfterMs, publishedKeys } from "./chat-platform-keys.ts";

/** A platform whose keys are behind two documents, as Bot Framework's are. */
const signer = { platform: "signed-chat", signingKeys(answers: readonly PlatformResponse[]) {
  if (answers.length === 0) return { read: "https://keys.example.test/metadata" };
  if (answers.length === 1) return answers[0].status === 200 ? { read: JSON.parse(answers[0].body).keys } : { failed: "unknown" };
  return { keys: answers[1].body, keepFor: 3600 };
} } as unknown as ChatPlatformConnector;

function stand() {
  let clock = 1_000_000, version = 1, down = false;
  const reads: string[] = [];
  const transport: GuardedOutsideTransport = async request => {
    reads.push(request.url);
    assert.equal(request.method, "GET");
    if (down) throw new Error("unreachable");
    await new Promise(resolve => setTimeout(resolve, 5));
    if (request.url.endsWith("/metadata")) return { status: 200, body: JSON.stringify({ keys: "https://keys.example.test/set" }) };
    return { status: 200, body: "keys-" + version };
  };
  const keys = publishedKeys(transport, () => clock);
  return { keys, reads, tick: (ms: number) => { clock += ms; }, rotate: () => { version++; }, fail: (value: boolean) => { down = value; } };
}

test("keys are read once for deliveries that arrive together, and kept for the time the platform allows", async () => {
  const { keys, reads, tick, rotate } = stand();
  assert.deepEqual(await Promise.all([keys.current(signer), keys.current(signer), keys.current(signer)]), ["keys-1", "keys-1", "keys-1"]);
  assert.deepEqual(reads, ["https://keys.example.test/metadata", "https://keys.example.test/set"]);
  rotate();
  tick(3600_000 - 1);
  assert.equal(await keys.current(signer), "keys-1");
  tick(1);
  assert.equal(await keys.current(signer), "keys-2");
  assert.equal(reads.length, 4);
});

test("a refused delivery reads the keys again only when what is kept is five minutes old", async () => {
  const { keys, reads, tick, rotate } = stand();
  await keys.current(signer);
  rotate();
  assert.equal(await keys.refreshed(signer), undefined);
  tick(keysRefreshAfterMs - 1);
  assert.equal(await keys.refreshed(signer), undefined);
  assert.equal(reads.length, 2);
  tick(1);
  assert.equal(await keys.refreshed(signer), "keys-2");
  assert.equal(await keys.current(signer), "keys-2");
  assert.equal(reads.length, 4);
});

test("when the platform does not answer, nothing new is kept and a delivery a minute later asks again", async () => {
  const { keys, reads, fail, tick } = stand();
  fail(true);
  assert.equal(await keys.current(signer), undefined);
  fail(false);
  // A failed reading is not tried again for a minute, whatever arrives meanwhile.
  assert.equal(await keys.current(signer), undefined);
  assert.equal(reads.length, 1);
  tick(keysRetryAfterMs);
  assert.equal(await keys.current(signer), "keys-1");
  tick(3600_000);
  fail(true);
  assert.equal(await keys.current(signer), undefined);
  assert.equal(reads.length, 4);
  assert.equal(await keys.refreshed(signer), undefined);
  assert.equal(reads.length, 4);
});
