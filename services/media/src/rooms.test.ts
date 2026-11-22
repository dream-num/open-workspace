import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { readConfig } from "./config.ts";
import { Rooms } from "./rooms.ts";
import { serve, verify } from "./server.ts";

/*
 * The media service against mediasoup itself: rooms by call and epoch, every object owned by its endpoint, the lease,
 * operations looked up after a lost answer, and the signed RPC (RTC-019, RTC-020, RTC-023, RTC-024, RTC-025).
 */

const secret = "a-secret-for-the-media-tests";
const config = readConfig({ WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_WORKERS: "1", WORKSPACE_RTC_PORTS: "47000-47099", WORKSPACE_RTC_MEDIA_PORT: "0" });
let rooms: Rooms;
before(async () => { rooms = new Rooms(config); await rooms.start(); });
after(() => rooms.close());

const run = (method: string, call: string, epoch: number, endpoint?: string, payload: Record<string, unknown> = {}, operationId?: string) =>
  rooms.execute({ method, call, epoch, ...(endpoint ? { endpoint } : {}), ...(operationId ? { operationId } : {}), payload }) as Promise<any>;
const refused = async (work: Promise<unknown>, code: string) => { await assert.rejects(work, (error: { code?: string }) => error.code === code); };

test("a room is placed once per epoch; an old epoch acts on nothing and a newer one places it again", async () => {
  const first = await run("room.ensure", "c1", 1);
  assert.equal((await run("room.ensure", "c1", 1)).room, first.room, "ensuring again at the same epoch answers the same room");
  assert.ok(first.rtpCapabilities.codecs.some((codec: { mimeType: string }) => codec.mimeType === "audio/opus"));
  await run("transport.create", "c1", 1, "e1", { direction: "send" });
  await refused(run("transport.create", "c1", 0, "e1", { direction: "send" }), "stale_epoch");
  const second = await run("room.ensure", "c1", 2);
  assert.notEqual(second.room, first.room);
  await refused(run("room.ensure", "c1", 1), "stale_epoch");
  assert.equal((await run("room.inspect", "c1", 2)).endpoints.length, 0, "the old epoch's transports went with its room");
  await refused(run("transport.create", "nowhere", 1, "e1", { direction: "send" }), "not_found");
});

test("every transport, producer and consumer is its endpoint's: another endpoint, call or epoch reaches none of them (RAT-10)", async () => {
  await run("room.ensure", "c2", 1);
  await run("room.ensure", "c3", 1);
  const send = await run("transport.create", "c2", 1, "ada", { direction: "send" });
  const recv = await run("transport.create", "c2", 1, "grace", { direction: "recv" });
  const elsewhere = await run("transport.create", "c3", 1, "grace", { direction: "recv" });
  assert.ok(send.iceCandidates.length > 0 && send.dtlsParameters.fingerprints.length > 0);
  await refused(run("transport.connect", "c2", 1, "grace", { transport: send.id, dtlsParameters: send.dtlsParameters }), "forbidden");
  await refused(run("transport.restartIce", "c3", 1, "ada", { transport: send.id }), "not_found");
  await refused(run("consumer.create", "c3", 1, "grace", { transport: elsewhere.id, producer: "anything", rtpCapabilities: {} }), "not_found");
  await refused(run("producer.create", "c2", 1, "grace", { transport: recv.id, kind: "audio", rtpParameters: {} }), "forbidden");
  assert.ok((await run("transport.restartIce", "c2", 1, "ada", { transport: send.id })).iceParameters.usernameFragment, "an ICE restart gives new parameters");
});

test("an operation is done once: sent again or looked up after its answer was lost, it answers what it made (RAT-09)", async () => {
  await run("room.ensure", "c4", 1);
  const made = await run("transport.create", "c4", 1, "ada", { direction: "send" }, "op-1");
  assert.equal((await run("transport.create", "c4", 1, "ada", { direction: "send" }, "op-1")).id, made.id);
  assert.deepEqual(await run("operation.get", "c4", 1, undefined, {}, "op-1"), { state: "done", result: made });
  assert.deepEqual(await run("operation.get", "c4", 1, undefined, {}, "op-never"), { state: "unknown" });
  assert.equal((await run("room.inspect", "c4", 1)).endpoints[0].transports, 1);
});

test("an endpoint whose lease is not renewed loses its media, and one renewed keeps it (RTC-025, RAT-11)", async () => {
  await run("room.ensure", "c5", 1);
  await run("transport.create", "c5", 1, "ada", { direction: "send" });
  await run("transport.create", "c5", 1, "grace", { direction: "send" });
  const now = Date.now();
  await run("endpoint.renew", "c5", 1, undefined, { endpoints: ["ada"], until: now + 30_000 });
  rooms.expire(now + 20_000);
  assert.deepEqual((await run("room.inspect", "c5", 1)).endpoints.map((entry: { id: string }) => entry.id), ["ada"], "Grace's first lease ran out");
  rooms.expire(now + 30_001);
  assert.deepEqual((await run("room.inspect", "c5", 1)).endpoints, []);
  await run("transport.create", "c5", 1, "alan", { direction: "send" });
  await run("endpoint.close", "c5", 1, "alan");
  assert.deepEqual((await run("room.inspect", "c5", 1)).endpoints, [], "closing an endpoint closes its media at once");
});

test("a track is received only by a device that can decode its codec, made paused and resumed when asked (RAT-14, RTC-030, RTC-031)", async () => {
  const room = await run("room.ensure", "c7", 1);
  const send = await run("transport.create", "c7", 1, "ada", { direction: "send" });
  const recv = await run("transport.create", "c7", 1, "grace", { direction: "recv" });
  const opus = room.rtpCapabilities.codecs.find((codec: { mimeType: string }) => codec.mimeType === "audio/opus");
  const produced = await run("producer.create", "c7", 1, "ada", {
    transport: send.id, kind: "audio", source: "microphone",
    rtpParameters: { codecs: [{ mimeType: "audio/opus", payloadType: opus.preferredPayloadType, clockRate: 48_000, channels: 2 }], encodings: [{ ssrc: 11_111 }] },
  });
  await refused(run("consumer.create", "c7", 1, "grace", { transport: recv.id, producer: produced.id, rtpCapabilities: { codecs: [] } }), "unsupported");
  await refused(run("consumer.create", "c7", 1, "ada", { transport: send.id, producer: produced.id, rtpCapabilities: room.rtpCapabilities }), "forbidden");
  const consumed = await run("consumer.create", "c7", 1, "grace", { transport: recv.id, producer: produced.id, rtpCapabilities: room.rtpCapabilities });
  assert.equal(consumed.kind, "audio");
  assert.deepEqual(await run("consumer.resume", "c7", 1, "grace", { consumer: consumed.id }), { paused: false });
  await refused(run("consumer.resume", "c7", 1, "ada", { consumer: consumed.id }), "forbidden");
  await run("producer.close", "c7", 1, "ada", { producer: produced.id });
  await refused(run("consumer.resume", "c7", 1, "grace", { consumer: consumed.id }), "not_found");
});

test("the RPC is answered only for the workspace's signature, fresh, over its own address", async () => {
  const server = serve(config, rooms);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const body = JSON.stringify({ method: "room.ensure", call: "c6", epoch: 1, payload: {} });
    const signed = (key: string, at = Date.now()) => ({ "x-media-timestamp": String(at), "x-media-signature": createHmac("sha256", key).update(`${at}.${body}`).digest("hex") });
    assert.equal((await fetch(`${url}/rpc`, { method: "POST", body })).status, 401);
    assert.equal((await fetch(`${url}/rpc`, { method: "POST", body, headers: signed("another-secret-entirely") })).status, 401);
    assert.equal((await fetch(`${url}/rpc`, { method: "POST", body, headers: signed(secret, Date.now() - 10 * 60 * 1000) })).status, 401, "a recorded request does not play again later");
    const answer = await (await fetch(`${url}/rpc`, { method: "POST", body, headers: signed(secret) })).json() as { ok: boolean; result: { room: string } };
    assert.equal(answer.ok, true);
    const health = await (await fetch(`${url}/health`)).json() as { ok: boolean; workers: number; listen: { ports: string } };
    assert.deepEqual([health.ok, health.workers, health.listen.ports], [true, 1, "47000-47099"]);
    assert.equal(verify(secret, "12", "x", body), false);
  } finally {
    server.close();
  }
});
