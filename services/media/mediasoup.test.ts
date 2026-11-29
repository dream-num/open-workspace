import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { supportedCodecs } from "@open-workspace/core/call-signaling";
import type { MediaRtpCapabilities, MediaRtpCodec } from "@open-workspace/core/media-service";
import { workerBin } from "mediasoup";
import { createMediasoupEngine } from "./mediasoup.ts";
import { createMediaService, MediaRpcError } from "./registry.ts";

/*
 * The registry on mediasoup itself: a real worker, Router, WebRTC transports, producers and consumers, with the RTP
 * parameters a browser would send. No browser connects, so no DTLS handshake happens and no packet is forwarded: what
 * is shown is that the pinned mediasoup takes what the service gives it, in the order the service enforces, and
 * decides by its own router whether a receiver can use a codec (RAT-13, RAT-14). Skipped where the worker binary was
 * not fetched (`pnpm install` without the build step).
 */

const refused = (code: string) => (error: unknown) => error instanceof MediaRpcError && error.code === code;
const dtls = { role: "client", fingerprints: [{ algorithm: "sha-256", value: Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0").toUpperCase()).join(":") }] };
const opus = { mid: "0", codecs: [{ mimeType: "audio/opus", payloadType: 111, clockRate: 48000, channels: 2, parameters: { minptime: 10, useinbandfec: 1 } }], encodings: [{ ssrc: 11111111 }], rtcp: { cname: "ada" } };
const h264 = {
  mid: "1", encodings: [{ ssrc: 22222222, rtx: { ssrc: 22222223 } }], rtcp: { cname: "ada" },
  codecs: [
    { mimeType: "video/H264", payloadType: 102, clockRate: 90000, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 }, rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }] },
    { mimeType: "video/rtx", payloadType: 103, clockRate: 90000, parameters: { apt: 102 } },
  ],
};
const vp8 = { mid: "2", codecs: [{ mimeType: "video/VP8", payloadType: 96, clockRate: 90000, rtcpFeedback: [{ type: "nack" }] }], encodings: [{ ssrc: 33333333 }], rtcp: { cname: "ada" } };
/** A receiver that has the router's codecs except those named: Safari before it took VP8, a browser without H.264. */
const without = (router: MediaRtpCapabilities, ...mimes: string[]): MediaRtpCapabilities => {
  const gone = (router.codecs ?? []).filter((codec) => mimes.includes(codec.mimeType)).map((codec) => codec.preferredPayloadType);
  return { ...router, codecs: (router.codecs ?? []).filter((codec: MediaRtpCodec) => !mimes.includes(codec.mimeType) && !gone.includes(codec.parameters?.apt)) };
};

test("on mediasoup: negotiation in order, objects made once, and codecs decided by the router (RAT-13, RAT-14)", { skip: existsSync(workerBin) ? false : "the mediasoup worker binary is not installed" }, async (context) => {
  const port = 42000 + Math.floor(Math.random() * 2000);
  const engine = await createMediasoupEngine({ workers: 1, listenIp: "127.0.0.1", ports: port });
  const media = createMediaService({ engine, nodeId: "node-a" });
  context.after(() => media.close());
  assert.equal(engine.name, "mediasoup");
  const { network } = await media.handle("node.describe", {});
  assert.equal(network?.listenIp, "127.0.0.1");
  assert.deepEqual(network?.ports, { first: port, last: port });

  const room = await media.handle("room.create", { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID() });
  assert.deepEqual(supportedCodecs(room.routerRtpCapabilities), { audio: ["audio/opus"], video: ["video/VP8", "video/H264"] }, "the router speaks the published matrix");
  const ada = { callId: "call-1", epoch: 1, endpointId: "ada" }, bob = { ...ada, endpointId: "bob" };
  const send = await media.handle("transport.create", { ...ada, direction: "send", operationId: randomUUID() });
  assert.ok(send.iceCandidates.length >= 1 && send.iceCandidates.every((candidate) => candidate.port === port), "transports share the worker's one port");
  assert.ok(Array.isArray(send.dtlsParameters.fingerprints));

  await assert.rejects(media.handle("producer.create", { ...ada, transportHandle: send.transportHandle, kind: "audio", source: "microphone", rtpParameters: opus, operationId: randomUUID() }), refused("out_of_order"));
  await assert.rejects(media.handle("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: { role: "client" } }), refused("invalid_request"));
  await media.handle("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: dtls });
  await media.handle("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: dtls });
  const operationId = randomUUID();
  const microphone = { ...ada, transportHandle: send.transportHandle, kind: "audio" as const, source: "microphone" as const, rtpParameters: opus, operationId };
  const [mic, again] = await Promise.all([media.handle("producer.create", microphone), media.handle("producer.create", microphone)]);
  assert.deepEqual(again, mic);
  const camera = await media.handle("producer.create", { ...ada, transportHandle: send.transportHandle, kind: "video", source: "camera", rtpParameters: h264, operationId: randomUUID() });
  const screen = await media.handle("producer.create", { ...ada, transportHandle: send.transportHandle, kind: "video", source: "screen", rtpParameters: vp8, operationId: randomUUID() });
  await assert.rejects(media.handle("producer.create", { ...ada, transportHandle: send.transportHandle, kind: "audio", source: "screen-audio", operationId: randomUUID(),
    rtpParameters: { ...opus, mid: "3", codecs: [{ mimeType: "audio/PCMU", payloadType: 0, clockRate: 8000 }], encodings: [{ ssrc: 44444444 }] } }), refused("invalid_request"), "a codec outside the matrix is not taken");
  assert.equal(media.inspect()[0].objects.filter((entry) => entry.kind === "producer").length, 3);

  const recv = await media.handle("transport.create", { ...bob, direction: "recv", operationId: randomUUID() });
  const consume = (producerHandle: string, rtpCapabilities: MediaRtpCapabilities) =>
    media.handle("consumer.create", { ...bob, transportHandle: recv.transportHandle, producerHandle, rtpCapabilities, operationId: randomUUID() });
  // A receiver without H.264 cannot have the H.264 camera, and is told so; it still gets the audio and the VP8 screen.
  const noH264 = without(room.routerRtpCapabilities, "video/H264");
  await assert.rejects(consume(camera.producerHandle, noH264), refused("unsupported_codec"));
  await assert.rejects(consume(screen.producerHandle, without(room.routerRtpCapabilities, "video/VP8")), refused("unsupported_codec"));
  const heard = await consume(mic.producerHandle, noH264);
  const shared = await consume(screen.producerHandle, noH264);
  assert.deepEqual([heard.kind, heard.paused, shared.kind, shared.paused], ["audio", true, "video", true]);
  assert.equal(shared.rtpParameters.codecs?.[0]?.mimeType, "video/VP8");
  const seen = await consume(camera.producerHandle, room.routerRtpCapabilities);
  assert.equal(seen.rtpParameters.codecs?.[0]?.mimeType, "video/H264", "nothing is transcoded: the consumer gets the producer's codec");
  await assert.rejects(media.handle("consumer.resume", { ...bob, consumerHandle: seen.consumerHandle }), refused("out_of_order"));
  await media.handle("transport.connect", { ...bob, transportHandle: recv.transportHandle, dtlsParameters: dtls });
  assert.deepEqual(await media.handle("consumer.resume", { ...bob, consumerHandle: seen.consumerHandle }), { paused: false });
  assert.deepEqual(await media.handle("producer.pause", { ...ada, producerHandle: mic.producerHandle }), { paused: true });
  assert.ok((await media.handle("transport.restartIce", { ...ada, transportHandle: send.transportHandle })).iceParameters.usernameFragment);

  // A new epoch closes the room in the engine too, and the old handles are gone.
  await media.handle("room.create", { callId: "call-1", epoch: 2, workspace: "acme", operationId: randomUUID() });
  await assert.rejects(media.handle("producer.resume", { ...ada, producerHandle: mic.producerHandle }), refused("stale_epoch"));
  await assert.rejects(media.handle("producer.resume", { ...ada, epoch: 2, producerHandle: mic.producerHandle }), refused("not_found"));
  assert.deepEqual(media.inspect().map((entry) => [entry.epoch, entry.objects.length]), [[2, 0]]);
});

test("one room shares a native pipe per source and receiver router, and returns its capacity after the last listener", { skip: existsSync(workerBin) ? false : "the mediasoup worker binary is not installed" }, async t => {
  const port = 44000 + Math.floor(Math.random() * 2000);
  const engine = await createMediasoupEngine({ workers: 2, listenIp: "127.0.0.1", ports: port });
  const media = createMediaService({ engine, nodeId: "node-a", singleRouterReceivers: 1, consumersPerWorker: 3 });
  t.after(() => media.close());
  const room = { callId: "large", epoch: 1 };
  const { routerRtpCapabilities } = await media.handle("room.create", { ...room, workspace: "acme", operationId: randomUUID() });
  const publisher = { ...room, endpointId: "presenter" };
  const send = await media.handle("transport.create", { ...publisher, direction: "send", operationId: randomUUID() });
  await media.handle("transport.connect", { ...publisher, transportHandle: send.transportHandle, dtlsParameters: dtls });
  const { producerHandle } = await media.handle("producer.create", { ...publisher, transportHandle: send.transportHandle, kind: "audio", source: "microphone", rtpParameters: opus, operationId: randomUUID() });

  const listeners = await Promise.all(["a", "b", "c", "d"].map(async endpointId => {
    const endpoint = { ...room, endpointId };
    const recv = await media.handle("transport.create", { ...endpoint, direction: "recv", operationId: randomUUID() });
    return { ...endpoint, transportHandle: recv.transportHandle, port: recv.iceCandidates[0].port };
  }));
  assert.deepEqual(listeners.map(listener => listener.port), [port, port + 1, port, port + 1]);
  const remote = listeners.filter(listener => listener.port === port + 1);
  const subscribe = (listener: typeof listeners[number]) => media.handle("consumer.create", { ...listener, producerHandle, rtpCapabilities: routerRtpCapabilities, operationId: randomUUID() });
  const forwarded = await Promise.all(remote.map(subscribe));
  const local = await subscribe(listeners[0]);
  const count = async () => (await media.handle("node.describe", {})).consumers;
  assert.equal(await count(), 4, "two remote consumers, one local consumer and one shared source-side pipe");
  for (let i = 0; i < remote.length; i++) {
    await media.handle("consumer.close", { ...remote[i], consumerHandle: forwarded[i].consumerHandle });
    assert.equal(await count(), i === 0 ? 3 : 1);
  }
  const again = await subscribe(remote[0]);
  assert.equal(again.rtpParameters.codecs?.[0].mimeType, "audio/opus", "a fresh subscription can re-open the pipe");
  await media.handle("producer.close", { ...publisher, producerHandle });
  assert.equal(await count(), 0);
  await assert.rejects(media.handle("consumer.resume", { ...listeners[0], consumerHandle: local.consumerHandle }), refused("not_found"));
  await assert.rejects(media.handle("consumer.resume", { ...remote[0], consumerHandle: again.consumerHandle }), refused("not_found"));
});
