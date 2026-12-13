import assert from "node:assert/strict";
import { test } from "node:test";
import { roomMediaChanges } from "./media.ts";
import type { MediaObjectRecord } from "./repository.ts";

test("one bounded room read delivers only a session's changes to 2000 distinct endpoints", async () => {
  const first: MediaObjectRecord = {
    workspace: "work", call: "call", id: "microphone", endpoint: "host", participant: "host",
    connectionEpoch: 1, mediaEpoch: 3, kind: "producer", source: "microphone", handle: "mic",
    connected: true, state: "active", version: 2, operationId: "published", createdAt: 20,
  };
  const rows: MediaObjectRecord[] = [
    first, { ...first, id: "own-transport", kind: "transport", endpoint: "device-7", state: "closed", version: 3 },
    ...Array.from({ length: 2000 }, (_, i): MediaObjectRecord => ({ ...first, id: "consumer-" + i, kind: "consumer", producer: "microphone",
      endpoint: "device-" + i, state: "closed", version: 4 })),
    { ...first, id: "later", version: 5 }, { ...first, id: "old-epoch", mediaEpoch: 2, version: 4 },
  ];
  let reads = 0;
  const project = await roomMediaChanges({ async mediaObjectsSince(workspace, call, since) {
    reads++;
    assert.deepEqual([workspace, call, since], ["work", "call", 1]);
    return rows;
  } }, "work", "call", 1, { mediaEpoch: 3, mediaVersion: 4 });
  for (let i = 0; i < 2000; i++) {
    const known = new Set(i === 1 ? ["microphone"] : []);
    const changes = project("device-" + i, i === 2 ? 2 : 1, known);
    const expected: string[] = [];
    if (i !== 2) expected.push(i === 1 ? "producer.changed" : "producer.added");
    if (i === 7) expected.push("transport.closed");
    expected.push("consumer.closed");
    assert.deepEqual(changes.at(-1), { type: "consumer.closed", consumer: "consumer-" + i, producer: "microphone", reason: "closed" });
    assert.deepEqual(changes.map(change => change.type), expected);
    if (i === 7) assert.deepEqual(changes[1], { type: "transport.closed", transport: "own-transport", reason: "closed" });
  }
  assert.equal(reads, 1);
});
