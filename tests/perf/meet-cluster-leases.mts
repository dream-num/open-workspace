// Opt-in control-plane drill. No browser, transport or RTP stream is created for a synthetic lease.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { MEDIA_RPC, type MediaLease } from "../../platform/core/src/media-service.ts";
import { mediaClusterServer } from "../../apps/api/src/rtc-cluster.testing.ts";
import { clusterMediaNodes } from "../../modules/rtc/server/media-cluster.ts";
import { deviceLeaseBatches } from "../../modules/rtc/server/media.ts";
import { createMediasoupEngine } from "../../services/media/mediasoup.ts";
import { createMediaService } from "../../services/media/registry.ts";
import { serveMedia } from "../../services/media/server.ts";

test("100,000 device leases cross the OWS agent and expire independently", async t => {
  const secret = randomBytes(32).toString("hex");
  const { app, admin, attach } = await mediaClusterServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet",
    WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_SECRET: secret,
  });
  let clock = Date.now();
  const engine = await createMediasoupEngine({ workers: 1, listenIp: "127.0.0.1", ports: 46000 + Math.floor(Math.random() * 1000) });
  const media = createMediaService({ engine, nodeId: "leases", leaseCheckMs: 0, now: () => clock });
  const service = serveMedia({ service: media, secret });
  t.after(() => service.close());
  await attach("leases", "http://127.0.0.1:" + await service.listen(0, "127.0.0.1"));
  const view = async () => (await app.capability("workspace.cluster.get", {}, admin)).body;
  const [{ client }] = await clusterMediaNodes({ view }, app.config.node)(secret, 5000);
  const seconds = 5;
  const rooms = Array.from({ length: 50 }, () => ({
    callId: randomUUID(), epoch: 1, endpoints: Array.from({ length: 2000 }, () => randomUUID()),
  }));
  for (const { callId, epoch } of rooms) {
    await client.call("room.create", { callId, epoch, workspace: "default", operationId: randomUUID(), leaseSeconds: seconds });
  }
  const bytes = (rooms: MediaLease[]) => Buffer.byteLength(JSON.stringify({ seconds, rooms }));
  async function renew(rooms: MediaLease[], expected: number) {
    const start = performance.now();
    const batches = deviceLeaseBatches(rooms, seconds);
    const results = await Promise.all(batches.map(batch => client.call("lease.renew", { seconds, rooms: batch })));
    const elapsedMs = Math.round(performance.now() - start);
    const renewed = results.reduce((total, result) => total + result.renewed, 0);
    assert.equal(renewed, expected);
    assert.deepEqual(results.flatMap(result => result.missing), []);
    const maxBytes = Math.max(...batches.map(bytes));
    assert.ok(maxBytes <= MEDIA_RPC.bodyBytes);
    return { renewed, elapsedMs, batches: batches.length, maxBytes };
  }
  const first = await renew(rooms, 100000);
  assert.equal(media.inspect().length, rooms.length);
  assert.ok(media.inspect().every(room => Object.keys(room.leases).length === 2000));
  clock += 3000;
  const second = await renew(rooms.map(room => ({ ...room, endpoints: room.endpoints.slice(1) })), 99950);
  clock += 2100;
  assert.equal(media.expire(), 50);
  clock += 3000;
  assert.equal(media.expire(), 99950);
  const report = { rooms: rooms.length, unbatchedBytes: bytes(rooms), limitBytes: MEDIA_RPC.bodyBytes, first, second, expired: [50, 99950] };
  t.diagnostic(JSON.stringify(report));
  if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
});
