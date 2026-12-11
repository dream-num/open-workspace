import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveRouter } from "./live-router.ts";

const path = process.env.WORKSPACE_TEST_LIVE_ROUTER;
test("a valid WebAssembly file without the live exports is refused at startup", () => {
  const emptyModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  assert.throws(() => createLiveRouter(emptyModule), /WORKSPACE_LIVE_ROUTER/);
});

test("the packaged Rust router isolates workspaces, deduplicates patterns and releases subscriptions", {
  skip: path ? false : "WORKSPACE_TEST_LIVE_ROUTER names no built artifact",
}, () => {
  type Peer = { workspace: string; types: Set<string> };
  const index = createLiveRouter<Peer>(path!);
  function change(peer: Peer, patterns: string[]) {
    const types = new Set(patterns);
    index.update(peer, types);
    peer.types = types;
    return peer;
  }
  const open = (workspace: string, patterns: string[]) => change({ workspace, types: new Set() }, patterns);
  const all = open("a.b", ["*"]);
  const both = open("a.b", ["chat.*", "chat.message.created"]);
  const exact = open("a.b", ["chat.message.created"]);
  const other = open("a", ["*"]);
  const match = () => index.matching("a.b", "chat.message.created");
  assert.deepEqual(match(), [all, both, exact]);
  assert.deepEqual(index.matching("a", "chat.message.created"), [other]);
  assert.deepEqual(index.matching("a.b", "chatty.message.created"), [all]);
  change(both, ["chat.message.*"]);
  change(exact, []);
  assert.deepEqual(match(), [all, both]);
  change(both, []);
  change(all, []);
  assert.deepEqual(match(), []);
  // Force growth of Wasm memory and repeat a subscription after full removal.
  for (let i = 0; i < 4000; i++) open("other", [`module${i}.event.*`]);
  change(exact, ["chat.message.created"]);
  assert.deepEqual(match(), [exact]);
});
