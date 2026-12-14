/* Candidate selection only. Both paths must return the same peers before timings are accepted. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { typeMatches } from "../../platform/core/src/live.ts";
import { createLiveRouter, localCandidates, type LocalBinding } from "../../platform/server-core/src/events/live-router.ts";

const path = process.env.WORKSPACE_TEST_LIVE_ROUTER;
const native = process.env.WORKSPACE_TEST_LIVE_NATIVE;
assert.ok(path || native, "Set WORKSPACE_TEST_LIVE_ROUTER or WORKSPACE_TEST_LIVE_NATIVE to a built artifact");
const workspace = "load";
const type = "chat.message.created";
const count = 10_000;
const iterations = 200;
type Peer = { workspace: string; types: Set<string>; id: number };

const median = (samples: number[]) => samples.toSorted((a, b) => a - b)[iterations / 2];

if (native) {
  const binding = createRequire(import.meta.url)(native) as LocalBinding;
  for (const shards of [1, 2, 4]) {
    const index = localCandidates<number>(binding);
    const recipients = new Map<string, Set<number>>();
    for (let id = 0; id < count; id += shards) {
      index.add(id, "reader-" + id);
      recipients.set("reader-" + id, new Set([id]));
    }
    const js: number[] = [], rust: number[] = [];
    for (let round = -20; round < iterations; round++) {
      // Rotate across the whole company. Include the cost of passing fresh strings across Node-API.
      const keys = Array.from({ length: 500 }, (_, i) => "reader-" + ((round + 20) * 47 + i) % count);
      const select = () => {
        const selected: number[] = [];
        for (const key of new Set(keys)) {
          const devices = recipients.get(key);
          if (devices) selected.push(...devices);
        }
        return selected;
      };
      const measure = (run: () => number[], samples: number[]) => {
        const start = performance.now();
        const result = run();
        if (round >= 0) samples.push(performance.now() - start);
        return result.sort((a, b) => a - b);
      };
      const node = () => measure(select, js);
      const batch = () => measure(() => index.select(keys), rust);
      if (round % 2) assert.deepEqual(node(), batch());
      else assert.deepEqual(batch(), node());
    }
    console.log(JSON.stringify({ count, shards, candidates: 500, iterations, jsMedianMs: median(js), nativeMedianMs: median(rust) }));
  }
}

if (path) for (const subscribed of [100, 500, count]) {
  const index = createLiveRouter<Peer>(path);
  const peers = new Set<Peer>();
  for (let id = 0; id < count; id++) {
    const peer = { workspace, types: new Set<string>(), id };
    const types = new Set([id < subscribed ? "chat.*" : "files.*"]);
    index.update(peer, types);
    peer.types = types;
    peers.add(peer);
  }
  const matches = (peer: Peer) => peer.workspace === workspace && typeMatches(peer.types, type);
  const scan = () => [...peers].filter(matches);
  const indexed = () => (index.candidates(workspace, type, peers.size) ?? [...peers]).filter(matches);
  assert.deepEqual(indexed().map(peer => peer.id), scan().map(peer => peer.id));
  const times = { scan: [] as number[], indexed: [] as number[] };
  for (let round = -20; round < iterations; round++) {
    for (const run of round % 2 ? [scan, indexed] : [indexed, scan]) {
      const start = performance.now();
      const result = run();
      const elapsed = performance.now() - start;
      assert.equal(result.length, subscribed);
      if (round >= 0) times[run === scan ? "scan" : "indexed"].push(elapsed);
    }
  }
  console.log(JSON.stringify({ count, subscribed, iterations, scanMedianMs: median(times.scan), rustMedianMs: median(times.indexed) }));
}
