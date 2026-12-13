import assert from "node:assert/strict";
import { test } from "node:test";
import { MEDIA_RPC, type MediaLease } from "@open-workspace/core/media-service";
import { deviceLeaseBatches } from "./media.ts";

function check(rooms: MediaLease[]) {
  const seconds = 5;
  const batches = deviceLeaseBatches(rooms, seconds);
  for (const batch of batches) {
    assert.ok(batch.length);
    assert.ok(Buffer.byteLength(JSON.stringify({ seconds, rooms: batch })) <= MEDIA_RPC.bodyBytes);
  }
  return batches;
}

test("100,000 device leases across 50 rooms fit the RPC limit without losing a room or a device", () => {
  const rooms = Array.from({ length: 50 }, (_, epoch) => ({
    callId: "call-" + epoch, epoch: epoch + 1,
    endpoints: Array.from({ length: 2000 }, (_, i) => String(epoch * 2000 + i).padStart(36, "0")),
  }));
  const batches = check(rooms);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), rooms);
});

test("renewals count UTF-8 bytes, preserve an empty room and split even a single oversized device list", () => {
  const room = { callId: "room", epoch: 2, endpoints: Array.from({ length: 3000 }, (_, i) => "\u65e5".repeat(80) + i) };
  const empty = { callId: "empty", epoch: 7, endpoints: [] };
  const parts = check([room, empty]).flat();
  assert.deepEqual(parts.pop(), empty);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.callId === room.callId && part.epoch === room.epoch));
  assert.deepEqual(parts.flatMap(part => part.endpoints), room.endpoints);
  assert.deepEqual(check([]), []);
});
