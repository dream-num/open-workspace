/* Candidate selection only. Both paths must return the same peers before timings are accepted. */
import assert from "node:assert/strict";
import { typeMatches } from "../../platform/core/src/live.ts";
import { createLiveRouter } from "../../platform/server-core/src/events/live-router.ts";

const path = process.env.WORKSPACE_TEST_LIVE_ROUTER;
assert.ok(path, "Set WORKSPACE_TEST_LIVE_ROUTER to the built ows_live.wasm");
const workspace = "load";
const type = "chat.message.created";
const count = 10_000;
const iterations = 200;
type Peer = { workspace: string; types: Set<string>; id: number };

for (const subscribed of [100, 500, count]) {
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
  const indexed = () => index.matching(workspace, type).filter(matches);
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
  const median = (samples: number[]) => samples.toSorted((a, b) => a - b)[iterations / 2];
  console.log(JSON.stringify({ count, subscribed, iterations, scanMedianMs: median(times.scan), rustMedianMs: median(times.indexed) }));
}
