import assert from "node:assert/strict";
import { test } from "node:test";
import { roomCapacity } from "./meet-room-capacity.ts";

test("the 500-person media profiles keep the normal consumer limit and leave room for cross-worker pipes", () => {
  assert.deepEqual(roomCapacity(500, "audio"), { workerCount: 2, singleRouterReceivers: 16, directConsumers: 499 });
  assert.deepEqual(roomCapacity(500, "camera"), { workerCount: 2, singleRouterReceivers: 16, directConsumers: 998 });
  assert.deepEqual(roomCapacity(500, "two-cameras"), { workerCount: 4, singleRouterReceivers: 16, directConsumers: 1498 });
});

test("the smallest media rehearsal can place a receiver on every configured worker", () => {
  assert.deepEqual(roomCapacity(4, "two-cameras"), { workerCount: 4, singleRouterReceivers: 1, directConsumers: 10 });
  assert.deepEqual(roomCapacity(4, "audio"), { workerCount: 2, singleRouterReceivers: 2, directConsumers: 3 });
  assert.deepEqual(roomCapacity(4, "camera"), { workerCount: 2, singleRouterReceivers: 2, directConsumers: 6 });
});
