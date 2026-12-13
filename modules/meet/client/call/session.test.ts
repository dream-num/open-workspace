import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_DEFAULTS, type ProducerView, type TrackSource } from "@open-workspace/core/call";
import type { SignalingChange, SignalingError, SignalingSnapshot } from "@open-workspace/core/call-signaling";
import type { MediaRtpCapabilities } from "@open-workspace/core/media-service";
import { startCallMedia, type CallMediaOptions, type MediaDevice } from "./session.ts";
import { SignalingRefused, type Signaling, type SignalingOptions } from "./signaling.ts";

/*
 * The page's media session against a call a test plays and a device that makes no connection (RAT-13 and RAT-14 on
 * the client's side; RTC-012, RTC-030, RTC-034): what is asked of the server, in which order, and what the page is
 * told. No browser and no WebRTC are involved.
 */

const producer = (id: string, source: TrackSource, endpoint = "bob-desk"): ProducerView =>
  ({ id, participant: "p-" + endpoint, endpoint, source, kind: source === "microphone" || source === "screen-audio" ? "audio" : "video", paused: false });
const chrome: MediaRtpCapabilities = { codecs: [{ mimeType: "audio/opus" }, { mimeType: "video/VP8" }, { mimeType: "video/H264" }] };
const track = (id: string) => ({ id }) as unknown as MediaStreamTrack;
const settled = async () => { for (let turn = 0; turn < 40; turn++) await new Promise((resolve) => setImmediate(resolve)); };

/** A call as the server would answer it: its tracks, what it refuses, and everything it was asked, in order. */
function call(producers: ProducerView[] = []) {
  const asked: string[] = [];
  const refuse = new Map<string, SignalingError>();
  const state = { epoch: 1, version: 5, producers, own: { transports: [] as { id: string; direction: "send" | "recv"; connected: boolean }[], producers: [], consumers: [] }, made: 0 };
  let channel: SignalingOptions | undefined;
  const opened: { grant: string; resume?: boolean }[] = [];
  const snapshot = (): SignalingSnapshot => ({
    call: { id: "call" } as SignalingSnapshot["call"], you: { participant: "p-ada", endpoint: "ada-desk", role: "participant", actions: ["call.join", "media.subscribe", "media.publishAudio"] },
    producers: state.producers, own: state.own, mediaEpoch: state.epoch, mediaVersion: state.version, routerRtpCapabilities: chrome, codecs: { audio: ["audio/opus"], video: ["video/VP8", "video/H264"] },
  });
  const signaling = (options: SignalingOptions): Signaling => {
    channel = options;
    const self: Signaling = {
      mediaEpoch: options.mediaEpoch, callId: options.callId, endpointId: options.endpointId, opened: Promise.resolve(), close() {},
      async request(method, payload) {
        const input = payload as Record<string, unknown>;
        const what = [method, input.direction, input.source, input.paused ? "paused" : undefined, input.producer ?? input.consumer ?? (method === "transport.connect" ? input.transport : undefined)].filter(Boolean).join(" ");
        asked.push(self.mediaEpoch === 1 ? what : `${what} @${self.mediaEpoch}`);
        const refusal = refuse.get(what) ?? refuse.get(method);
        if (refusal) throw new SignalingRefused(refusal);
        switch (method) {
          case "session.open": opened.push(input as { grant: string }); return snapshot() as never;
          case "session.sync": return { snapshot: snapshot(), mediaEpoch: state.epoch, mediaVersion: state.version } as never;
          case "transport.create": {
            const transport = { id: `${input.direction}-${++state.made}`, direction: input.direction as "send" | "recv", connected: false };
            state.own.transports.push(transport);
            return { transport: { ...transport, iceParameters: {}, iceCandidates: [], dtlsParameters: {} } } as never;
          }
          case "producer.create": return { producer: `mine-${input.source}-${++state.made}` } as never;
          case "consumer.create": {
            const source = state.producers.find((entry) => entry.id === input.producer)!;
            return { consumer: { id: "c-" + source.id, producer: source.id, participant: source.participant, endpoint: source.endpoint, source: source.source, kind: source.kind, rtpParameters: {}, paused: true } } as never;
          }
          default: return {} as never;
        }
      },
    };
    return self;
  };
  return {
    asked, refuse, state, opened, signaling,
    /** The server says what changed. */
    say(...changes: SignalingChange[]) { channel!.onChanges({ version: 1, event: "changes", callId: "call", mediaEpoch: state.epoch, mediaVersion: ++state.version, changes }); },
    /** The connection is lost, or the server ends the session with a reason. */
    drop(error?: SignalingError) { channel!.onClosed(error); },
  };
}

/** A device that connects a transport the first time it is used, as a browser's does, and makes no connection at all. */
function deviceOf(capabilities: MediaRtpCapabilities = chrome, options: { cannotConsume?: string } = {}) {
  const did: string[] = [];
  /** By transport: says that its connection failed, as a peer connection does. */
  const fail = new Map<string, () => void>();
  const device: MediaDevice = {
    async load() { did.push("load"); return capabilities; },
    canProduce: (kind) => (capabilities.codecs ?? []).some((codec) => codec.mimeType.toLowerCase().startsWith(kind + "/")),
    recvTransport(description, handlers) {
      let connected = false;
      fail.set(description.id, handlers.failed);
      return {
        async consume(consumer) {
          if (consumer.producer === options.cannotConsume) throw Object.assign(new Error("cannot consume this Producer"), { name: "UnsupportedError" });
          if (!connected) { connected = true; await handlers.connect({ fingerprints: [] }); }
          did.push("track " + consumer.producer);
          return { track: track(consumer.producer), close: () => void did.push("drop " + consumer.producer) };
        },
        close: () => void did.push("close " + description.id),
      };
    },
    sendTransport(description, handlers) {
      let connected = false;
      fail.set(description.id, handlers.failed);
      return {
        async produce(sent, source) {
          if (!connected) { connected = true; await handlers.connect({ fingerprints: [] }); }
          await handlers.produce(source, { codecs: [] });
          did.push(`send ${source} ${sent.id}`);
          return {
            pause: () => void did.push("pause " + source), resume: () => void did.push("resume " + source),
            replace: async (next) => void did.push(`replace ${source} ${next.id}`), close: () => void did.push("stop " + source),
          };
        },
        close: () => void did.push("close " + description.id),
      };
    },
  };
  return { device, did, fail };
}
const start = (server: ReturnType<typeof call>, extra: Partial<CallMediaOptions> = {}) => startCallMedia({
  callId: "call", endpointId: "ada-desk", mediaEpoch: 1, grant: "grant-1", signaling: server.signaling, delay: async () => {},
  rejoin: async () => ({ grant: "grant-2", mediaEpoch: server.state.epoch }), ...extra,
});

test("media is negotiated in the order it needs, and a consumer resumes only once its track is there (RTC-030, RAT-13)", async () => {
  const server = call([producer("mic", "microphone"), producer("cam", "camera"), producer("own", "microphone", "ada-desk")]);
  const { device, did } = deviceOf();
  const media = start(server, { device });
  assert.equal(media.state().phase, "connecting");
  await settled();
  assert.deepEqual(server.asked, [
    "session.open", "transport.create recv",
    "consumer.create mic", "transport.connect recv-1", "consumer.resume c-mic",
    "consumer.create cam", "consumer.resume c-cam",
  ]);
  assert.deepEqual(did, ["load", "track mic", "track cam"]);
  assert.deepEqual(server.opened, [{ grant: "grant-1" }]);
  const state = media.state();
  assert.deepEqual([state.phase, state.remote.map((entry) => [entry.producer.id, (entry.track as unknown as { id: string })?.id, entry.problem])], ["live", [["mic", "mic", undefined], ["cam", "cam", undefined]]]);
  assert.equal(state.producers.length, 3, "one's own track is listed, and not received");
  assert.equal(media.state(), state, "the state is the same object until something changes");

  // Publishing: the sending transport, its connection when the device first needs it, then the producer.
  let told = 0;
  media.subscribe(() => { told++; });
  await media.publish("microphone", track("local-mic"));
  await media.publish("microphone", track("local-mic"));
  assert.deepEqual(server.asked.slice(7), ["transport.create send", "transport.connect send-2", "producer.create microphone"]);
  assert.deepEqual(media.state().local, { microphone: { producer: "mine-microphone-3", paused: false } });
  assert.ok(told >= 1);
  // A track that comes later is received the same way; one that goes is dropped.
  server.state.producers = [...server.state.producers, producer("screen", "screen")];
  server.say({ type: "producer.added", producer: producer("screen", "screen") });
  await settled();
  assert.deepEqual(server.asked.slice(10), ["consumer.create screen", "consumer.resume c-screen"]);
  server.say({ type: "producer.removed", producer: "cam", reason: "closed" }, { type: "consumer.closed", consumer: "c-mic", producer: "mic", reason: "closed" });
  assert.deepEqual(media.state().remote.map((entry) => [entry.producer.id, !!entry.track]), [["mic", false], ["screen", true]]);
  assert.deepEqual(did.slice(-2), ["drop cam", "drop mic"], "what is no longer received is given up at the device too");
  await media.unpublish("microphone");
  assert.deepEqual([media.state().local, server.asked.at(-1), did.at(-1)], [{}, "producer.close mine-microphone-3", "stop microphone"]);
  await media.leave();
  assert.deepEqual([media.state().phase, server.asked.at(-1)], ["ended", "session.leave"]);
});

test("a track this device cannot use says so, and a device with no codec of a call asks for nothing (RTC-031, RAT-14)", async () => {
  const server = call([producer("mic", "microphone"), producer("cam", "camera")]);
  server.refuse.set("consumer.create cam", { code: "unsupported", reason: "unsupported_codec", message: "This device has none of the codecs that track is sent in, and nothing converts it." });
  const media = start(server, { device: deviceOf().device });
  await settled();
  assert.deepEqual(media.state().remote.map((entry) => [entry.producer.id, !!entry.track, entry.problem]), [["mic", true, undefined], ["cam", false, "unsupported_codec"]]);
  assert.ok(!server.asked.includes("consumer.resume c-cam"), "a consumer that does not exist is not resumed");

  const none = call([producer("mic", "microphone")]);
  const old = start(none, { device: deviceOf({ codecs: [{ mimeType: "audio/PCMU" }, { mimeType: "video/AV1" }] }).device });
  await settled();
  assert.deepEqual([old.state().phase, none.asked], ["unsupported", ["session.open"]]);
  await assert.rejects(old.publish("microphone", track("local")), /not set up/);

  // A page without a media device follows the call: it knows who publishes what, and asks for no media.
  const bare = call([producer("mic", "microphone")]);
  const follower = start(bare);
  await settled();
  assert.deepEqual([follower.state().phase, follower.state().producers.map((entry) => entry.id), follower.state().remote.map((entry) => !!entry.track), bare.asked], ["no_device", ["mic"], [false], ["session.open"]]);
  bare.say({ type: "producer.added", producer: producer("cam", "camera") });
  await settled();
  assert.deepEqual([follower.state().producers.map((entry) => entry.id), bare.asked], [["mic", "cam"], ["session.open"]]);
});

test("what a host stopped is gone and said to be, and publishing again is asked of the server, which may refuse (RTC-012, RAT-07)", async () => {
  const server = call();
  const { device, did } = deviceOf();
  let reread = 0;
  const media = start(server, { device, onCallChanged: () => { reread++; } });
  await settled();
  await media.publish("microphone", track("local-mic"));
  const mine = media.state().local.microphone!.producer;
  server.say({ type: "producer.added", producer: producer(mine, "microphone", "ada-desk") });
  server.say({ type: "producer.removed", producer: mine, reason: "stopped" }, { type: "call.changed" });
  assert.deepEqual([media.state().local, media.state().stopped, did.at(-1), reread], [{}, { microphone: "stopped" }, "stop microphone", 1]);
  // The rules do not let this person turn it on again: the server says so, and nothing is published.
  server.refuse.set("producer.create", { code: "forbidden", reason: "stopped", message: "A host stopped this, and the call's rules do not let you turn it on again." });
  await assert.rejects(media.publish("microphone", track("local-mic")), /rules do not let you/);
  assert.deepEqual([media.state().local, media.state().stopped], [{}, { microphone: "stopped" }]);
  // Once they do, it is the person's own act that publishes, and the stop is cleared.
  server.refuse.clear();
  await media.publish("microphone", track("local-mic"));
  assert.deepEqual([Object.keys(media.state().local), media.state().stopped], [["microphone"], {}]);
});

test("a new media epoch sets everything up again, a lost connection resumes with a new grant, and an ended session stays ended (RTC-019, RTC-034)", async () => {
  const server = call([producer("mic", "microphone")]);
  const { device, did } = deviceOf();
  const media = start(server, { device });
  await settled();
  await media.publish("camera", track("local-cam"));
  const before = server.asked.length;

  // The server placed the media again: the old transports are given up, and the same tracks go out under the new epoch.
  server.state.epoch = 2;
  server.state.own.transports = [];
  server.state.producers = [producer("mic-2", "microphone")];
  server.say({ type: "media.epoch", mediaEpoch: 2, reason: "placed_again" });
  assert.equal(media.state().phase, "reconnecting");
  await settled();
  assert.deepEqual(server.asked.slice(before), [
    "session.sync @2", "transport.create recv @2", "consumer.create mic-2 @2", "transport.connect recv-4 @2", "consumer.resume c-mic-2 @2",
    "transport.create send @2", "transport.connect send-5 @2", "producer.create camera @2",
  ]);
  assert.ok(did.includes("close recv-1") && did.includes("close send-2"));
  assert.deepEqual([media.state().phase, media.state().remote.map((entry) => entry.producer.id), Object.keys(media.state().local)], ["live", ["mic-2"], ["camera"]]);

  // The connection is lost: the endpoint joins again for a new grant and resumes with what it kept.
  const kept = server.asked.length;
  server.state.producers = [...server.state.producers, producer("late", "screen")];
  server.drop();
  assert.equal(media.state().phase, "reconnecting");
  await settled();
  assert.deepEqual(server.opened.at(-1), { grant: "grant-2", resume: true });
  assert.deepEqual(server.asked.slice(kept), ["session.open @2", "consumer.create late @2", "consumer.resume c-late @2"], "nothing that was kept is made again");
  assert.deepEqual([media.state().phase, media.state().remote.map((entry) => !!entry.track)], ["live", [true, true]]);

  // The server ends the session, as for a removed participant: no coming back, and the reason is the server's.
  server.drop({ code: "forbidden", reason: "stale_session", message: "A newer session of this device took over, or it left the call." });
  await settled();
  assert.deepEqual([media.state().phase, media.state().reason, server.opened.length], ["ended", "A newer session of this device took over, or it left the call.", 2]);

  // Where joining again is refused, the session ends after it was tried.
  const gone = call();
  let tries = 0;
  const over = start(gone, { device: deviceOf().device, rejoin: async () => { tries++; return undefined; } });
  await settled();
  gone.drop();
  await settled();
  assert.deepEqual([over.state().phase, tries], ["ended", 1]);
});

test("a muted source is paused at once and resumed only when the server agrees, and a camera turns to another track in its producer (RTC-011, RTC-012, RTC-030)", async () => {
  const server = call();
  const { device, did } = deviceOf();
  const media = start(server, { device });
  await settled();
  await media.publish("microphone", track("local-mic"));
  const mine = media.state().local.microphone!.producer;

  await media.pause("microphone");
  await media.pause("microphone");
  assert.deepEqual([server.asked.filter((what) => what.startsWith("producer.pause")), did.at(-1), media.state().local.microphone], [["producer.pause " + mine], "pause microphone", { producer: mine, paused: true }]);
  // Whether one's own source is paused is the device's to say: an older word of the server's does not unmute it.
  server.say({ type: "producer.changed", producer: producer(mine, "microphone", "ada-desk") });
  assert.equal(media.state().local.microphone!.paused, true);
  // The rules changed meanwhile: the server refuses, and nothing is sent again.
  server.refuse.set("producer.resume", { code: "forbidden", message: "The call's rules do not let you turn this on." });
  await assert.rejects(media.resume("microphone"), /rules do not let you/);
  assert.deepEqual([did.at(-1), media.state().local.microphone!.paused], ["pause microphone", true]);
  server.refuse.clear();
  await media.resume("microphone");
  assert.deepEqual([server.asked.at(-1), did.at(-1), media.state().local.microphone!.paused], ["producer.resume " + mine, "resume microphone", false]);

  // The other camera of a phone: another track, the same producer, and nothing asked of the server.
  await media.publish("camera", track("front"));
  const camera = media.state().local.camera!.producer, asked = server.asked.length;
  await media.replace("camera", track("back"));
  assert.deepEqual([did.at(-1), media.state().local.camera!.producer, server.asked.length], ["replace camera back", camera, asked]);
  await assert.rejects(media.replace("screen", track("none")), /not set up/);

  // The media is placed again: a muted microphone is published muted, and the camera with the track it has now.
  await media.pause("microphone");
  server.state.epoch = 2;
  server.state.own.transports = [];
  server.say({ type: "media.epoch", mediaEpoch: 2, reason: "placed_again" });
  await settled();
  assert.deepEqual(server.asked.filter((what) => what.startsWith("producer.create") && what.endsWith("@2")), ["producer.create microphone paused @2", "producer.create camera @2"]);
  assert.deepEqual(did.slice(-3), ["send microphone local-mic", "pause microphone", "send camera back"]);
  assert.deepEqual([media.state().local.microphone!.paused, media.state().local.camera!.paused], [true, false]);
});

test("a device whose own connection to the media failed joins again and sets everything up anew (RTC-034)", async () => {
  const server = call([producer("mic", "microphone")]);
  const { device, did, fail } = deviceOf();
  const media = start(server, { device });
  await settled();
  await media.publish("camera", track("local-cam"));
  const before = server.asked.length;

  // ICE or DTLS failed while signaling went on. Opening without `resume` has the server close what the endpoint had.
  server.state.own.transports = [];
  fail.get("recv-1")!();
  assert.equal(media.state().phase, "reconnecting");
  await settled();
  assert.deepEqual(server.opened.at(-1), { grant: "grant-2" });
  assert.deepEqual(server.asked.slice(before), [
    "session.open", "transport.create recv", "consumer.create mic", "transport.connect recv-4", "consumer.resume c-mic",
    "transport.create send", "transport.connect send-5", "producer.create camera",
  ]);
  assert.ok(did.includes("close recv-1") && did.includes("close send-2"));
  assert.deepEqual([media.state().phase, media.state().remote.map((entry) => !!entry.track), Object.keys(media.state().local), did.at(-1)], ["live", [true], ["camera"], "send camera local-cam"]);
  // A transport that was given up already has nothing left to fail.
  fail.get("recv-1")!();
  fail.get("send-2")!();
  await settled();
  assert.deepEqual([server.opened.length, media.state().phase], [2, "live"]);

  // A network that lets no media through fails every new connection the same way: after three tries within a
  // minute the session is over and says so, instead of joining again for ever. Failures far apart are each tried.
  let at = 0;
  const blocked = call();
  const stuck = deviceOf();
  const unreachable = start(blocked, { device: stuck.device, now: () => at });
  await settled();
  for (const [failing, opened, phase] of [["recv-1", 2, "live"], ["recv-2", 3, "live"], ["recv-3", 4, "live"], ["recv-4", 4, "ended"]] as const) {
    blocked.state.own.transports = [];
    stuck.fail.get(failing)!();
    await settled();
    assert.deepEqual([blocked.opened.length, unreachable.state().phase, unreachable.state().reason], [opened, phase, undefined], failing);
    at += 1000;
  }
  const slow = call();
  const flaky = deviceOf();
  const patient = start(slow, { device: flaky.device, now: () => at });
  await settled();
  for (const failing of ["recv-1", "recv-2", "recv-3", "recv-4", "recv-5"]) {
    at += 61_000;
    slow.state.own.transports = [];
    flaky.fail.get(failing)!();
    await settled();
  }
  assert.deepEqual([slow.opened.length, patient.state().phase], [6, "live"]);
});

test("what the device's own engine cannot use is said, closed at the server, and never asked for (RTC-031)", async () => {
  // The engine refuses a track the server let through: the tile says the format is the reason, and no consumer stays behind.
  const server = call([producer("mic", "microphone"), producer("cam", "camera")]);
  const media = start(server, { device: deviceOf(chrome, { cannotConsume: "cam" }).device });
  await settled();
  assert.deepEqual(media.state().remote.map((entry) => [entry.producer.id, !!entry.track, entry.problem]), [["mic", true, undefined], ["cam", false, "unsupported_codec"]]);
  assert.deepEqual(server.asked.filter((what) => what.includes("c-cam")), ["consumer.close c-cam"]);

  // A device with no video format of a call does not publish a camera, and asks nothing for it.
  const audioOnly = call();
  const listener = start(audioOnly, { device: deviceOf({ codecs: [{ mimeType: "audio/opus" }] }).device });
  await settled();
  const asked = audioOnly.asked.length;
  await assert.rejects(listener.publish("camera", track("local-cam")), /no format/);
  assert.deepEqual([audioOnly.asked.length, listener.state().local], [asked, {}]);
  await listener.publish("microphone", track("local-mic"));
  assert.deepEqual(Object.keys(listener.state().local), ["microphone"]);
});

test("a device whose network changed restarts ICE in place with fresh TURN credentials, and sets up anew only when that fails (RTC-033, RTC-034, RAT-17)", async () => {
  const server = call([producer("mic", "microphone")]);
  const { device, did } = deviceOf();
  /** By transport: what its peer connection says of itself, as a browser's does. */
  const say = new Map<string, Required<Pick<import("./session.ts").TransportHandlers, "failed" | "disconnected" | "connected">>>();
  const restarted: string[] = [];
  let restartFails = false;
  const restartable: MediaDevice = {
    ...device,
    recvTransport(description, handlers) {
      say.set(description.id, handlers as never);
      return { ...device.recvTransport(description, handlers), async restartIce(iceParameters, iceServers) {
        if (restartFails) throw new Error("The peer connection could not restart.");
        restarted.push(`${description.id} ${String(iceParameters.usernameFragment)} ${iceServers?.[0]?.username ?? "-"}`);
      } };
    },
    sendTransport(description, handlers) {
      say.set(description.id, handlers as never);
      return { ...device.sendTransport(description, handlers), async restartIce(iceParameters) { restarted.push(`${description.id} ${String(iceParameters.usernameFragment)}`); } };
    },
  };
  const restartIce = server.signaling;
  // The server answers a restart with new ICE parameters and a TURN credential made now.
  server.signaling = (options) => {
    const channel = restartIce(options);
    const ask = channel.request.bind(channel);
    channel.request = (async (method: string, payload: Record<string, unknown>) => {
      if (method !== "transport.restartIce") return ask(method as never, payload as never);
      await ask(method as never, payload as never);
      return { iceParameters: { usernameFragment: "fresh-" + payload.transport }, iceServers: [{ urls: ["turn:turn.test?transport=tcp"], username: "9999999999:ada-desk", credential: "c" }] };
    }) as typeof channel.request;
    return channel;
  };
  const media = start(server, { device: restartable, iceWaits: { restart: 50, disconnected: 20 } });
  await settled();
  await media.publish("microphone", track("local-mic"));
  const opened = server.opened.length, before = server.asked.length;

  // The network changes: the receiving connection fails. ICE is restarted on the same transport; nothing is set up anew.
  say.get("recv-1")!.failed();
  assert.equal(media.state().phase, "reconnecting");
  await settled();
  assert.deepEqual(server.asked.slice(before), ["transport.restartIce"]);
  assert.deepEqual(restarted, ["recv-1 fresh-recv-1 9999999999:ada-desk"], "the device takes the new parameters and the fresh credential");
  say.get("recv-1")!.connected();
  assert.equal(media.state().phase, "live");
  assert.equal(server.opened.length, opened, "no new session, no new grant");
  assert.deepEqual([media.state().remote.map((entry) => !!entry.track), Object.keys(media.state().local)], [[true], ["microphone"]], "what was received and sent goes on");

  // A connection that is only disconnected for a moment is left alone; one that stays so is restarted.
  say.get("send-2")!.disconnected();
  say.get("send-2")!.connected();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(restarted.length, 1);
  say.get("send-2")!.disconnected();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await settled();
  assert.deepEqual(restarted.at(-1), "send-2 fresh-send-2");
  say.get("send-2")!.connected();
  assert.equal(media.state().phase, "live");

  // A restart that does not bring the connection back within its wait gives way to setting everything up anew.
  server.state.own.transports = [];
  say.get("recv-1")!.failed();
  await new Promise((resolve) => setTimeout(resolve, 80));
  await settled();
  assert.equal(server.opened.length, opened + 1, "joined again, once");
  assert.deepEqual(server.opened.at(-1), { grant: "grant-2" });
  assert.ok(did.includes("close recv-1"));
  assert.equal(media.state().phase, "live");

  // A device whose engine cannot restart ICE sets up anew at once.
  restartFails = true;
  const recvNow = [...say.keys()].filter((id) => id.startsWith("recv")).at(-1)!;
  server.state.own.transports = [];
  say.get(recvNow)!.failed();
  await settled();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settled();
  assert.equal(server.opened.length, opened + 2);
});

test("100 muted publishers cost no new audio consumers until they speak", async () => {
  const tracks = Array.from({ length: 100 }, (_, i) => ({ ...producer("mic-" + i, "microphone", "seat-" + i), paused: true }));
  const server = call(tracks);
  const media = start(server, { device: deviceOf().device });
  await settled();
  assert.equal(media.state().remote.length, 100);
  assert.deepEqual(server.asked.filter(entry => entry.startsWith("consumer.")), []);
  const active = { ...tracks[42], paused: false };
  server.say({ type: "producer.changed", producer: active });
  await settled();
  server.say({ type: "producer.changed", producer: tracks[42] }, { type: "producer.changed", producer: active });
  await settled();
  assert.deepEqual(server.asked.filter(entry => entry.startsWith("consumer.")), ["consumer.create mic-42", "consumer.resume c-mic-42"]);
  await media.leave();
});

test("a camera leaving a full grid admits the next camera without disturbing the screen", async () => {
  const cameras = Array.from({ length: CALL_DEFAULTS.videos + 2 }, (_, i) => producer("cam-" + i, "camera", "seat-" + i));
  const server = call([...cameras, producer("slides", "screen")]);
  const media = start(server, { device: deviceOf().device });
  await settled();
  const playing = () => media.state().remote.filter(entry => entry.track).map(entry => entry.producer.id);
  assert.deepEqual(playing(), [...cameras.slice(0, -2).map(entry => entry.id), "slides"]);
  const before = playing();
  server.say({ type: "producer.changed", producer: { ...cameras[2], paused: true } });
  await settled();
  server.say({ type: "producer.changed", producer: cameras[2] });
  await settled();
  assert.deepEqual(playing(), before);
  assert.equal(server.asked.filter(entry => entry === "consumer.create cam-2").length, 1);
  server.say({ type: "producer.removed", producer: cameras[0].id, reason: "closed" });
  await settled();
  assert.deepEqual(playing(), [...cameras.slice(1, -1).map(entry => entry.id), "slides"]);
  const waiting = cameras.at(-1)!;
  server.say({ type: "producer.changed", producer: { ...waiting, paused: true } });
  server.say({ type: "producer.removed", producer: cameras[1].id, reason: "closed" });
  await settled();
  assert.ok(!playing().includes(waiting.id));
  server.say({ type: "producer.changed", producer: waiting });
  await settled();
  assert.ok(playing().includes(waiting.id));
  assert.equal(server.asked.filter(entry => entry === "consumer.create slides").length, 1);
  await media.leave();
});

test("a gallery hold shows the avatar and returns the original track without signaling or hiding shared content", async () => {
  const server = call([producer("mic", "microphone"), producer("cam", "camera"), producer("slides", "screen")]);
  const { device } = deviceOf();
  const receive = device.recvTransport;
  let refresh: (() => void) | undefined, held = false;
  device.recvTransport = (description, handlers) => {
    refresh = handlers.galleryChanged;
    const transport = receive(description, handlers);
    return { ...transport, async consume(consumer) {
      const made = await transport.consume(consumer);
      return { ...made, held: () => consumer.source === "camera" && held };
    } };
  };
  const media = start(server, { device });
  await settled();
  const before = media.state().remote.map(row => row.track);
  const requests = server.asked.length;
  held = true;
  refresh!();
  assert.deepEqual(media.state().remote.map(row => row.track), [before[0], undefined, before[2]]);
  held = false;
  refresh!();
  assert.equal(media.state().remote[1].track, before[1]);
  assert.equal(server.asked.length, requests);
  await media.leave();
});
