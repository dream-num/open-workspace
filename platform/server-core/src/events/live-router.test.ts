import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { createLiveRouter, localCandidates, type LocalBinding } from "./live-router.ts";

const path = process.env.WORKSPACE_TEST_LIVE_ROUTER;
const native = process.env.WORKSPACE_TEST_LIVE_NATIVE;

test("RT1: the native batch selector returns local devices once across rebinds and removals", {
  skip: native ? false : "WORKSPACE_TEST_LIVE_NATIVE names no built artifact",
}, () => {
  const binding = createRequire(import.meta.url)(native!) as LocalBinding;
  const numeric = localCandidates<number>(binding);
  numeric.add(0, "zero");
  assert.deepEqual(numeric.select(["zero"]), [0]);
  const first = localCandidates<string>(binding);
  const second = localCandidates<string>(binding);
  for (let i = 0; i < 500; i++) (i % 2 ? second : first).add("device-" + i, "key-" + i);
  first.add("phone", "key-0");
  const keys = Array.from({ length: 500 }, (_, i) => "key-" + i);
  const local = first.select([...keys, ...keys]);
  assert.equal(local.length, 251);
  assert.equal(second.select(keys).length, 250);
  assert.equal(new Set([...local, ...second.select(keys)]).size, 501);
  first.add("phone", "other");
  first.remove("device-0");
  assert.deepEqual(first.select(["key-0"]), []);
  assert.deepEqual(first.select(["other"]), ["phone"]);
  assert.deepEqual(second.select(["other"]), []);
});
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
  assert.deepEqual(index.candidates("a.b", "chat.message.created", 100), [all, both, exact]);
  const dense = index.candidates("a.b", "chat.message.created", 4);
  // Older artifacts lack the bounded ABI and still supply all matching peers.
  if (dense) assert.deepEqual(dense, [all, both, exact]);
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
