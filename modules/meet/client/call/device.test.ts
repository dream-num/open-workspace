import assert from "node:assert/strict";
import { test } from "node:test";
import * as mediasoupClient from "mediasoup-client";
import type { types } from "mediasoup-client";
import type { ProducerView, TrackSource } from "@open-workspace/core/call";
import { supportedCodecs, type SignalingSnapshot } from "@open-workspace/core/call-signaling";
import type { MediaDtlsParameters, MediaRtpCapabilities, MediaRtpParameters } from "@open-workspace/core/media-service";
import { cameraProfile } from "./camera-layers.ts";
import { loadMediaDevice, type MediaEngine } from "./device.ts";
import { startCallMedia } from "./session.ts";
import type { Signaling, SignalingOptions } from "./signaling.ts";

/*
 * The page's media device on the installed mediasoup-client, with the handler that library ships for running without
 * a browser (`FakeHandler`, and its `testFakeParameters`): the real Device, Transport, Producer and Consumer and their
 * events, and no peer connection. What is checked is the adapter: when the server is asked, with what, and what
 * becomes of the page's tracks (RTC-030, RTC-031, RTC-011). No DTLS handshake happens and no packet is sent here; a
 * browser's own handler is only run by the browser tests (tests/meet-media.spec.ts).
 */

// Node hands a CommonJS package over as the default export, and by name where it can tell the names.
const client = ((mediasoupClient as unknown as { default?: typeof mediasoupClient }).default ?? mediasoupClient);
const fake = client.testFakeParameters;
const router = () => fake.generateRouterRtpCapabilities() as unknown as MediaRtpCapabilities;

/** The engine with its stand-in for a browser. `transports` are the library's own, to make their connection fail. */
function engine() {
  const transports: types.Transport[] = [];
  const load = async (): Promise<MediaEngine> => ({ Device: { async factory() {
    const device = await client.Device.factory({ handlerFactory: client.FakeHandler.createFactory(fake) });
    device.observer.on("newtransport", (transport) => { transports.push(transport); });
    return device;
  } } });
  return { load, transports };
}

/** A captured track, as far as the engine looks at one: its kind, whether it is enabled, and whether it was stopped. */
function capture(kind: "audio" | "video", id: string) {
  const events = new EventTarget();
  const track = {
    id, kind, enabled: true, readyState: "live" as "live" | "ended",
    stop() { track.readyState = "ended"; },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events),
  };
  return track as unknown as MediaStreamTrack;
}
const description = (direction: "send" | "recv") => {
  const remote = fake.generateTransportRemoteParameters();
  return { id: remote.id, direction, iceParameters: remote.iceParameters, iceCandidates: remote.iceCandidates, dtlsParameters: remote.dtlsParameters } as unknown as Parameters<NonNullable<Awaited<ReturnType<typeof loadMediaDevice>>>["sendTransport"]>[0];
};
const consumerOf = (codecMimeType: string, producer: string, source: TrackSource) => {
  const remote = fake.generateConsumerRemoteParameters({ codecMimeType });
  return { id: remote.id, producer, participant: "p-bob", endpoint: "bob-desk", source, kind: remote.kind, rtpParameters: remote.rtpParameters as unknown as MediaRtpParameters, paused: true as const };
};
const settled = async () => { for (let turn = 0; turn < 60; turn++) await new Promise((resolve) => setImmediate(resolve)); };

test("only supported HD cameras send a thumbnail alongside the main encoding", () => {
  const hd = { width: 1280, height: 720 };
  const vp8 = { kind: "video" as const, mimeType: "video/VP8", preferredPayloadType: 96, clockRate: 90000 };
  const h264 = { ...vp8, mimeType: "video/H264", preferredPayloadType: 102, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f" } };
  const codecs = [vp8, h264];
  const selected = cameraProfile("camera", "Chrome111", codecs, hd, 8);
  assert.equal(selected?.codec, h264);
  assert.equal(selected?.codecOptions.videoGoogleStartBitrate, 1500);
  assert.equal(selected?.encodings[1].maxBitrate, 1_500_000);
  assert.equal(cameraProfile("camera", "Chrome111", [vp8], hd, 8)?.encodings[1].maxBitrate, 2_500_000);
  assert.deepEqual(selected?.encodings.map(layer => layer.scaleResolutionDownBy), [8, 1]);
  assert.deepEqual(selected?.encodings.map(layer => layer.maxFramerate), [5, 30]);
  assert.equal(cameraProfile("camera", "Chrome111", [vp8], hd, 8)?.codec, vp8);
  assert.equal(cameraProfile("camera", "Chrome111", [{ ...h264, parameters: {} }], hd, 8), undefined);
  assert.equal(cameraProfile("camera", "Chrome111", codecs, hd, 4), undefined);
  assert.equal(cameraProfile("camera", "Chrome111", codecs, { ...hd, height: 360 }, 8), undefined);
  assert.equal(cameraProfile("screen", "Chrome111", codecs, hd, 8), undefined);
  assert.equal(cameraProfile("camera", "Safari12", codecs, hd, 8), undefined);
});

test("without an engine for the browser there is no device, and the page does not pretend to have one", async () => {
  // Node has no WebRTC, as a browser without it: the engine is not even fetched.
  assert.equal(await loadMediaDevice(), undefined);
  // The engine knows no handler for what it runs in.
  assert.equal(await loadMediaDevice({ engine: async () => client }), undefined);
  // Its script could not be fetched.
  assert.equal(await loadMediaDevice({ engine: async () => { throw new Error("Failed to fetch dynamically imported module"); } }), undefined);
});

test("the device is loaded once with what the router speaks, and answers what it can receive and send (RTC-030, RTC-031)", async () => {
  const device = (await loadMediaDevice({ engine: engine().load }))!;
  assert.equal(device.canProduce("audio"), false, "nothing can be sent before the device knows the router");
  const capabilities = await device.load(router());
  // The stand-in browser has Opus and VP8 of the call's formats, and no H.264.
  assert.deepEqual(supportedCodecs(capabilities), { audio: ["audio/opus"], video: ["video/VP8"] });
  assert.deepEqual([device.canProduce("audio"), device.canProduce("video")], [true, true]);
  // A session that sets its media up again loads the same device again: the engine is not loaded twice.
  assert.deepEqual(await device.load(router()), capabilities);
});

test("a sending transport connects when it is first used and asks for each producer by its source; the page's tracks stay the page's (RTC-011, RTC-030)", async () => {
  const device = (await loadMediaDevice({ engine: engine().load }))!;
  await device.load(router());
  const asked: string[] = [];
  let dtls: MediaDtlsParameters | undefined;
  const sent = new Map<TrackSource, MediaRtpParameters>();
  const send = device.sendTransport(description("send"), {
    connect: async (dtlsParameters) => { asked.push("connect"); dtls = dtlsParameters; },
    produce: async (source, rtpParameters) => { asked.push("produce " + source); sent.set(source, rtpParameters); return "producer-" + source; },
    failed: () => { asked.push("failed"); },
  });
  assert.deepEqual(asked, [], "making a transport asks nothing of the server");

  const microphone = capture("audio", "mic-1"), camera = capture("video", "cam-front"), screen = capture("video", "screen-1");
  const audio = await send.produce(microphone, "microphone");
  const video = await send.produce(camera, "camera");
  const shared = await send.produce(screen, "screen");
  assert.deepEqual(asked, ["connect", "produce microphone", "produce camera", "produce screen"]);
  assert.ok(Array.isArray((dtls as { fingerprints?: unknown[] }).fingerprints), "the transport's own DTLS parameters go to the server");
  assert.deepEqual([...sent].map(([source, parameters]) => [source, parameters.codecs?.[0]?.mimeType]), [["microphone", "audio/opus"], ["camera", "video/VP8"], ["screen", "video/VP8"]]);

  // Pausing silences the track without closing it; resuming gives it back.
  audio.pause();
  assert.deepEqual([microphone.enabled, microphone.readyState], [false, "live"]);
  audio.resume();
  assert.equal(microphone.enabled, true);

  // The other camera goes out through the same producer: nothing is asked of the server, and the first is not stopped here.
  const back = capture("video", "cam-back");
  await video.replace(back);
  assert.deepEqual([asked.length, camera.readyState, back.readyState], [4, "live", "live"]);

  // Closing a producer, or the transport with the rest, stops no track: the page stops what it captured.
  shared.close();
  send.close();
  assert.deepEqual([microphone, camera, back, screen].map((track) => track.readyState), ["live", "live", "live", "live"]);
  await assert.rejects(send.produce(capture("audio", "mic-2"), "microphone"), /closed/);
});

test("a server that refuses a producer leaves none behind at the device", async () => {
  const device = (await loadMediaDevice({ engine: engine().load }))!;
  await device.load(router());
  const send = device.sendTransport(description("send"), {
    connect: async () => {}, failed() {},
    produce: async () => { throw Object.assign(new Error("A host stopped this."), { code: "forbidden", reason: "stopped" }); },
  });
  const microphone = capture("audio", "mic-1");
  await assert.rejects(send.produce(microphone, "microphone"), (error: Error & { reason?: string }) => error.message === "A host stopped this." && error.reason === "stopped");
  assert.equal(microphone.readyState, "live", "the page decides what becomes of its track");
});

test("a receiving transport connects when it is first used, hands each consumer's track over, and refuses a format the browser lacks (RTC-030, RTC-031)", async () => {
  const device = (await loadMediaDevice({ engine: engine().load }))!;
  await device.load(router());
  const asked: string[] = [];
  const recv = device.recvTransport(description("recv"), { connect: async () => { asked.push("connect"); }, failed: () => { asked.push("failed"); } });
  const voice = await recv.consume(consumerOf("audio/opus", "bob-mic", "microphone"));
  const picture = await recv.consume(consumerOf("video/VP8", "bob-cam", "camera"));
  assert.deepEqual([asked, voice.track.kind, picture.track.kind, voice.track.readyState], [["connect"], "audio", "video", "live"]);
  // Nothing transcodes, and the device does not pretend: the stand-in browser has no H.264.
  await assert.rejects(recv.consume(consumerOf("video/H264", "bob-screen", "screen")), (error: Error) => error.name === "UnsupportedError");
  // A consumer that is given up ends its track; the others go on.
  voice.close();
  assert.deepEqual([voice.track.readyState, picture.track.readyState], ["ended", "live"]);
  recv.close();
  assert.equal(picture.track.readyState, "ended");
});

test("a transport whose connection failed says so once it has, and a passing disconnection does not", async () => {
  const { load, transports } = engine();
  const device = (await loadMediaDevice({ engine: load }))!;
  await device.load(router());
  const told: string[] = [];
  device.recvTransport(description("recv"), { connect: async () => {}, failed: () => { told.push("recv"); } });
  device.sendTransport(description("send"), { connect: async () => {}, produce: async () => "p", failed: () => { told.push("send"); } });
  const state = (transport: types.Transport, next: types.ConnectionState) => (transport.handler as unknown as { setConnectionState(state: types.ConnectionState): void }).setConnectionState(next);
  for (const next of ["connecting", "connected", "disconnected", "connected"] as const) state(transports[0], next);
  assert.deepEqual(told, []);
  state(transports[1], "failed");
  state(transports[0], "failed");
  assert.deepEqual(told, ["send", "recv"]);
});

test("a call's media session runs on the device: the order media needs, a muted microphone, and everything closed on leaving (RTC-030)", async () => {
  const bob: ProducerView[] = [
    { id: "bob-mic", participant: "p-bob", endpoint: "bob-desk", source: "microphone", kind: "audio", paused: false },
    { id: "bob-cam", participant: "p-bob", endpoint: "bob-desk", source: "camera", kind: "video", paused: false },
  ];
  const asked: string[] = [];
  let made = 0;
  // A call as the server answers it, with the parameters a mediasoup router would give.
  const signaling = (options: SignalingOptions): Signaling => ({
    mediaEpoch: options.mediaEpoch, callId: options.callId, endpointId: options.endpointId, opened: Promise.resolve(), close() {},
    async request(method, payload) {
      const input = payload as Record<string, unknown>;
      asked.push([method, input.direction, input.source, input.paused ? "paused" : undefined, typeof input.producer === "string" ? input.producer : undefined].filter(Boolean).join(" "));
      switch (method) {
        case "session.open": return {
          call: { id: "call" }, you: { participant: "p-ada", endpoint: "ada-desk", role: "participant", actions: ["call.join", "media.subscribe", "media.publishAudio", "media.publishVideo"] },
          producers: bob, own: { transports: [], producers: [], consumers: [] }, mediaEpoch: 1, mediaVersion: 1, routerRtpCapabilities: router(), codecs: { audio: ["audio/opus"], video: ["video/VP8", "video/H264"] },
        } as unknown as SignalingSnapshot as never;
        case "transport.create": {
          const transport = description(input.direction as "send" | "recv");
          assert.equal(input.direction === "recv", !!supportedCodecs(input.rtpCapabilities as MediaRtpCapabilities).audio.length, "the receiving transport states what the device receives");
          return { transport } as never;
        }
        case "transport.connect": assert.ok((input.dtlsParameters as { fingerprints?: unknown[] }).fingerprints?.length); return { connected: true } as never;
        case "consumer.create": {
          const source = bob.find((entry) => entry.id === input.producer)!;
          return { consumer: consumerOf(source.kind === "audio" ? "audio/opus" : "video/VP8", source.id, source.source) } as never;
        }
        case "producer.create": assert.ok((input.rtpParameters as MediaRtpParameters).codecs?.length); return { producer: `ada-${String(input.source)}-${++made}` } as never;
        default: return {} as never;
      }
    },
  });
  const device = await loadMediaDevice({ engine: engine().load });
  const media = startCallMedia({ callId: "call", endpointId: "ada-desk", mediaEpoch: 1, grant: "grant", device, signaling, rejoin: async () => undefined });
  await settled();
  assert.deepEqual(asked, [
    "session.open", "transport.create recv",
    "consumer.create bob-mic", "transport.connect", "consumer.resume",
    "consumer.create bob-cam", "consumer.resume",
  ]);
  const state = media.state();
  assert.deepEqual([state.phase, state.remote.map((entry) => [entry.producer.id, entry.track?.kind, entry.track?.readyState, entry.problem])], ["live", [["bob-mic", "audio", "live", undefined], ["bob-cam", "video", "live", undefined]]]);
  const [voice, picture] = state.remote.map((entry) => entry.track!);

  const microphone = capture("audio", "mic-1"), camera = capture("video", "cam-1");
  await media.publish("microphone", microphone);
  await media.publish("camera", camera);
  assert.deepEqual(asked.slice(7), ["transport.create send", "transport.connect", "producer.create microphone", "producer.create camera"]);
  await media.pause("microphone");
  assert.deepEqual([asked.at(-1), microphone.enabled, media.state().local.microphone], ["producer.pause ada-microphone-1", false, { producer: "ada-microphone-1", paused: true }]);
  await media.resume("microphone");
  assert.deepEqual([asked.at(-1), microphone.enabled], ["producer.resume ada-microphone-1", true]);

  await media.unpublish("camera");
  assert.deepEqual([asked.at(-1), camera.readyState, Object.keys(media.state().local)], ["producer.close ada-camera-2", "live", ["microphone"]]);
  // Leaving closes both transports and with them what is received; what was captured is the page's to stop.
  await media.leave();
  assert.deepEqual([asked.at(-1), media.state().phase, voice.readyState, picture.readyState, microphone.readyState], ["session.leave", "ended", "ended", "ended", "live"]);
});

test("loadMediaDevice forwards iceTransportPolicy: relay and iceServers to both transports (TRN-002)", async () => {
  const seen: { direction: string; iceTransportPolicy?: RTCIceTransportPolicy; iceServers?: unknown }[] = [];
  const stubTransport = () => ({ on() {}, close() {}, produce: async () => ({ pause() {}, resume() {}, replaceTrack: async () => {}, close() {} }), consume: async () => ({ track: capture("audio", "r"), close() {} }), updateIceServers: async () => {}, restartIce: async () => {} });
  const device = (await loadMediaDevice({
    iceServers: [{ urls: ["turns:turn.example.com:443?transport=tcp"], username: "1900000000:ep-1", credential: "sig" }],
    iceTransportPolicy: "relay",
    engine: async () => ({
      Device: {
        factory: async () => ({
          loaded: true,
          recvRtpCapabilities: router(),
          canProduce: () => true,
          load: async () => {},
          createSendTransport: (opts: { iceTransportPolicy?: RTCIceTransportPolicy; iceServers?: unknown }) => { seen.push({ direction: "send", iceTransportPolicy: opts.iceTransportPolicy, iceServers: opts.iceServers }); return stubTransport(); },
          createRecvTransport: (opts: { iceTransportPolicy?: RTCIceTransportPolicy; iceServers?: unknown }) => { seen.push({ direction: "recv", iceTransportPolicy: opts.iceTransportPolicy, iceServers: opts.iceServers }); return stubTransport(); },
        }) as unknown as Awaited<ReturnType<import("mediasoup-client").types.Device["load"]>> & never,
      },
    }),
  }))!;
  device.sendTransport(description("send"), { connect: async () => {}, produce: async () => "p1", failed() {} });
  device.recvTransport(description("recv"), { connect: async () => {}, failed() {} });
  assert.deepEqual(seen.map((entry) => [entry.direction, entry.iceTransportPolicy]), [["send", "relay"], ["recv", "relay"]]);
  assert.equal((seen[0].iceServers as { urls: string[] }[])[0].urls[0], "turns:turn.example.com:443?transport=tcp");
});

test("auto relay fallback escalates device policy and reconnects via rejoin() with a fresh single-use grant (TRN-002)", async () => {
  const seenPolicies: (RTCIceTransportPolicy | undefined)[] = [];
  const openedGrants: string[] = [];
  const stateHandlers: ((state: string) => void)[] = [];
  let fallbackCount = 0;

  const stubTransport = () => ({
    on(event: string, fn: (state: string) => void) {
      if (event === "connectionstatechange") stateHandlers.push(fn);
    },
    close() {},
    produce: async () => ({ pause() {}, resume() {}, replaceTrack: async () => {}, close() {} }),
    consume: async () => ({ track: capture("audio", "r"), close() {} }),
    updateIceServers: async () => {},
    restartIce: async () => { throw new Error("UDP blocked during ICE restart"); },
  });

  const device = (await loadMediaDevice({
    iceServers: [{ urls: ["turns:turn.example.com:443?transport=tcp"], username: "1900000000:ep-1", credential: "sig" }],
    iceTransportPolicy: "all",
    engine: async () => ({
      Device: {
        factory: async () => ({
          loaded: true,
          recvRtpCapabilities: router(),
          canProduce: () => true,
          load: async () => {},
          createSendTransport: (opts: { iceTransportPolicy?: RTCIceTransportPolicy }) => { seenPolicies.push(opts.iceTransportPolicy); return stubTransport(); },
          createRecvTransport: (opts: { iceTransportPolicy?: RTCIceTransportPolicy }) => { seenPolicies.push(opts.iceTransportPolicy); return stubTransport(); },
        }) as unknown as Awaited<ReturnType<import("mediasoup-client").types.Device["load"]>> & never,
      },
    }),
  }))!;

  const bob = [{ id: "bob-mic", endpoint: "bob-1", participant: "p-bob", source: "microphone", kind: "audio", paused: false }];
  const signaling = () => ({
    callId: "call", endpointId: "ada-desk", mediaEpoch: 1, opened: Promise.resolve(),
    close() {},
    request: async (method: string, payload: unknown) => {
      const input = payload as Record<string, unknown>;
      switch (method) {
        case "session.open":
          openedGrants.push(String(input.grant));
          return {
            call: { id: "call" }, you: { participant: "p-ada", endpoint: "ada-desk", role: "participant", actions: ["call.join", "media.subscribe"] },
            producers: bob, own: { transports: [], producers: [], consumers: [] }, mediaEpoch: 1, mediaVersion: 1, routerRtpCapabilities: router(), codecs: { audio: ["audio/opus"], video: ["video/VP8"] },
          } as unknown as SignalingSnapshot as never;
        case "transport.create":
          return { transport: description(input.direction as "send" | "recv") } as never;
        case "transport.restartIce":
          return { iceParameters: { usernameFragment: "u2", password: "p2" }, iceServers: [{ urls: ["turns:turn.example.com:443?transport=tcp"], username: "1900000100:ep-1", credential: "sig2" }] } as never;
        case "consumer.create":
          return { consumer: consumerOf("audio/opus", "bob-mic", "microphone") } as never;
        default:
          return { connected: true } as never;
      }
    },
  });

  let rejoinCalls = 0;
  const media = startCallMedia({
    callId: "call", endpointId: "ada-desk", mediaEpoch: 1, grant: "grant-1",
    device, signaling, delay: async () => {},
    rejoin: async () => ({ grant: `grant-${++rejoinCalls + 1}`, mediaEpoch: 1 }),
    onIceFallback: () => { fallbackCount += 1; },
  });
  await settled();
  assert.deepEqual(openedGrants, ["grant-1"]);
  assert.deepEqual(seenPolicies, ["all"]);

  // Simulate transport failure whose ICE restart rejects: session escalates to relay policy and rejoins with fresh grant-2.
  stateHandlers[0]?.("failed");
  await settled();
  assert.equal(fallbackCount, 1);
  assert.equal(rejoinCalls, 1);
  assert.deepEqual(openedGrants, ["grant-1", "grant-2"]);
  assert.deepEqual(seenPolicies, ["all", "relay"]);
  assert.equal(media.state().phase, "live");
  await media.leave();
});
