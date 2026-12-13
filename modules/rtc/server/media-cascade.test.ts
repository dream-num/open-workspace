import assert from "node:assert/strict";
import { test } from "node:test";
import { MEDIA_RPC, type MediaCascade, type MediaEvent, type MediaNode } from "@open-workspace/core/media-service";
import { eventForOwner, pairId, pairOf } from "./media-cascade.ts";
import { boundClient, chooseMediaNode, type MediaNodes } from "./media-cluster.ts";
import type { MediaServiceClient } from "./media-client.ts";

function target(id: string, role: MediaCascade["role"], consumers = 0, group = "local"): Awaited<ReturnType<MediaNodes>>[number] {
  const description: MediaNode = {
    nodeId: id, bootId: id, engine: { name: "test", version: "1" }, rooms: 0, protocol: MEDIA_RPC.version,
    cascade: { role, group }, leases: true, consumers, capacity: { workers: 1, consumersPerWorker: 100 },
  };
  const call = async (method: string) => {
    assert.equal(method, "node.describe");
    return description;
  };
  const client = { call, settled: call } as MediaServiceClient;
  return { id, client, draining: false, cpu: 0 };
}

test("RTC-051: a scheduled pair selects a compatible edge and keeps draining members only for existing bindings", async () => {
  const origin = target("origin", "origin", 10);
  const edge = target("edge", "edge", 2);
  const busy = target("busy", "edge", 99);
  const others = [target("remote", "edge", 0, "other"), target("full", "edge", 100)];
  const nodes = [...others, busy, origin, edge];
  const { node } = await chooseMediaNode(nodes);
  assert.deepEqual(pairOf(node.id), { origin: origin.id, edge: edge.id });
  edge.draining = true;
  assert.equal((await chooseMediaNode(nodes)).node.id, pairId(origin.id, busy.id));
  assert.ok(boundClient(nodes, node.id));
  assert.equal(boundClient([origin, busy], node.id), undefined);
  assert.equal((await chooseMediaNode([origin, edge, ...others])).node.id, origin.id);
  await assert.rejects(chooseMediaNode([edge, busy, ...others]), { code: "unreachable" });
});

test("RTC-051: only the pinned receiver's transport closure is marked for the edge", () => {
  const event: MediaEvent = { type: "object.closed", sequence: 1, at: 1, workspace: "test", callId: "a", epoch: 1,
    endpointId: "b", kind: "transport", handle: "t", reason: "lease_expired" };
  const pair = pairId("a", "b");
  assert.equal(eventForOwner(pair, "c", event), undefined);
  assert.equal(eventForOwner(pair, "a", event), event);
  assert.deepEqual(eventForOwner(pair, "b", event), { ...event, handle: "edge/t" });
  assert.equal(pairOf("edge/a/a"), undefined);
  assert.equal(pairOf("edge/a/b/c"), undefined);
});
