import { Device, type types } from "mediasoup-client";
import { candidatesFor, selectedOffer, type RouteProfile } from "./meet-network-path.ts";
import { hasVideoCounters } from "./meet-video-sample.ts";
import { videoConstraints } from "../../modules/meet/client/call/devices.ts";
import type { SignalingMethod, SignalingPayloads } from "@open-workspace/core/call-signaling";

declare function signal<M extends SignalingMethod>(person: number, method: M, input: SignalingPayloads[M]["request"]): Promise<SignalingPayloads[M]["result"]>;

const audio = new AudioContext();
interface CameraReceiver { consumer: types.Consumer; element: HTMLVideoElement; playbackFailed: boolean }
interface Published { audio: string; camera?: string; port: number }
const issuedCandidates = new WeakMap<types.Transport, types.IceCandidate[]>();
const listeners = new Map<number, { consumer: types.Consumer; transport: types.Transport; analyser: AnalyserNode; element: HTMLMediaElement; camera?: CameraReceiver; secondCamera?: CameraReceiver }>();
const owned: types.Transport[] = [];
let sender: { person: number; transport: types.Transport; producer: types.Producer; camera?: types.Producer } | undefined;

// Each page uses one browser and one router capability set; the Device only probes codec support.
// Every signed-in endpoint still creates its own native WebRTC transport, DTLS connection and decoder.
let probed: Promise<Device> | undefined;
async function capabilitiesOf(routerRtpCapabilities: types.RtpCapabilities) {
  const device = await Device.factory();
  await device.load({ routerRtpCapabilities });
  return device;
}

async function connect(person: number, capabilities: types.RtpCapabilities, direction: "send" | "recv", route: RouteProfile) {
  const device = await (probed ??= capabilitiesOf(capabilities));
  const { transport: description } = await signal(person, "transport.create", {
    direction, ...(direction === "recv" ? { rtpCapabilities: device.recvRtpCapabilities } : {}),
  });
  const issued = description as unknown as types.TransportOptions;
  const options = { ...issued, iceCandidates: candidatesFor(issued.iceCandidates, route) };
  const transport = direction === "send" ? device.createSendTransport(options) : device.createRecvTransport(options);
  issuedCandidates.set(transport, options.iceCandidates);
  owned.push(transport);
  transport.on("connect", ({ dtlsParameters }, done, failed) => {
    signal(person, "transport.connect", { transport: transport.id, dtlsParameters }).then(done, failed);
  });
  return { transport, port: options.iceCandidates[0].port };
}

export async function publish(person: number, capabilities: types.RtpCapabilities, includeCamera: boolean, route: RouteProfile): Promise<Published> {
  // The injected WAV loops on Chrome's native capture device independently of renderer/Web Audio scheduling.
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    video: includeCamera && videoConstraints() });
  const { transport, port } = await connect(person, capabilities, "send", route);
  transport.on("produce", ({ kind, rtpParameters }, done, failed) => {
    signal(person, "producer.create", { transport: transport.id, source: kind === "video" ? "camera" : "microphone", rtpParameters }).then(({ producer }) => done({ id: producer }), failed);
  });
  const producer = await transport.produce({ track: stream.getAudioTracks()[0] });
  const camera = includeCamera ? await transport.produce({ track: stream.getVideoTracks()[0] }) : undefined;
  sender = { person, transport, producer, camera };
  return { audio: producer.id, port, ...(camera && { camera: camera.id }) };
}

const videoSeries = new WeakMap<types.Consumer | types.Producer, { id: string; generation: number }>();

async function videoSample(track: types.Producer | types.Consumer, direction: "outbound" | "inbound") {
  const stats = await track.getStats();
  const row = [...stats.values()].find(entry => entry.type === direction + "-rtp" && entry.kind === "video");
  let series = videoSeries.get(track);
  if (row && row.id !== series?.id) {
    series = { id: row.id, generation: (series?.generation ?? 0) + 1 };
    videoSeries.set(track, series);
  }
  return { sampledAt: performance.now(), series: row ? series!.generation : null,
    packets: direction === "inbound" ? row?.packetsReceived : row?.packetsSent,
    bytes: direction === "inbound" ? row?.bytesReceived : row?.bytesSent,
    frames: direction === "inbound" ? row?.framesDecoded : row?.framesEncoded,
    width: Number(row?.frameWidth ?? 0), height: Number(row?.frameHeight ?? 0),
    codec: row?.codecId ? stats.get(row.codecId)?.mimeType : undefined };
}

/** A new inbound RTP report can appear after play starts. Collect an opening series before the timed sample. */
export async function waitForCameraReports() {
  const waiting = new Map<types.Consumer | types.Producer, "inbound" | "outbound">();
  if (sender?.camera) waiting.set(sender.camera, "outbound");
  for (const { camera, secondCamera } of listeners.values()) {
    if (camera) waiting.set(camera.consumer, "inbound");
    if (secondCamera) waiting.set(secondCamera.consumer, "inbound");
  }
  const deadline = performance.now() + 5_000;
  while (waiting.size) {
    await Promise.all([...waiting].map(async ([track, direction]) => {
      if (hasVideoCounters(await videoSample(track, direction))) waiting.delete(track);
    }));
    if (!waiting.size || performance.now() >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** Source telemetry distinguishes an interrupted capture/transport from a subscriber forwarding failure. */
export async function publisherSample() {
  if (!sender) throw new Error("The publishing microphone is not connected.");
  const report = await sender.producer.getStats();
  const outbound = [...report.values()].find(row => row.type === "outbound-rtp" && row.kind === "audio");
  const source = [...report.values()].find(row => row.type === "media-source" && row.kind === "audio");
  const capture = sender.camera?.track?.getSettings();
  return { packets: Number(outbound?.packetsSent ?? 0), bytes: Number(outbound?.bytesSent ?? 0), energy: Number(source?.totalAudioEnergy ?? 0),
    trackState: sender.producer.track?.readyState, connection: sender.transport.connectionState,
    ...(sender.camera && { camera: { ...await videoSample(sender.camera, "outbound"), trackState: sender.camera.track?.readyState,
      capture: { width: capture?.width, height: capture?.height, frameRate: capture?.frameRate } } }) };
}

export async function listen(person: number, capabilities: types.RtpCapabilities, published: Published, route: RouteProfile, extraCamera?: string) {
  await audio.resume();
  const { transport, port } = await connect(person, capabilities, "recv", route);
  async function receive(producer: string) {
    const { consumer: view } = await signal(person, "consumer.create", { producer, transport: transport.id });
    return transport.consume({ id: view.id, producerId: producer, kind: view.kind, rtpParameters: view.rtpParameters as types.RtpParameters });
  }
  const consumer = await receive(published.audio);
  const stream = new MediaStream([consumer.track]);
  async function tile(id: string): Promise<CameraReceiver> {
    const element = document.createElement("video");
    element.playsInline = true;
    element.muted = true;
    element.style.width = "12vw";
    document.body.append(element);
    return { consumer: await receive(id), element, playbackFailed: false };
  }
  const camera = published.camera ? await tile(published.camera) : undefined;
  const secondCamera = extraCamera ? await tile(extraCamera) : undefined;
  if (camera) stream.addTrack(camera.consumer.track);
  if (secondCamera) secondCamera.element.srcObject = new MediaStream([secondCamera.consumer.track]);
  const element = camera?.element ?? document.createElement("audio");
  element.srcObject = stream;
  element.volume = 0;
  if (!camera) await element.play();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 2048;
  audio.createMediaStreamSource(stream).connect(analyser);
  listeners.set(person, { consumer, transport, analyser, element, camera, secondCamera });
  await signal(person, "consumer.resume", { consumer: consumer.id });
  for (const tile of [camera, secondCamera]) {
    if (!tile) continue;
    await signal(person, "consumer.resume", { consumer: tile.consumer.id });
    // One stalled decoder must not prevent the other people joining or their measurements being retained.
    void tile.element.play().catch(() => { tile.playbackFailed = true; });
  }
  return port;
}

export async function sample(only?: number) {
  const group = [...listeners].filter(([person]) => only === undefined || person === only);
  return Promise.all(group.map(async ([person, { consumer, transport, analyser, camera, secondCamera }]) => {
    const report = await consumer.getStats();
    const inbound = [...report.values()].find(row => row.type === "inbound-rtp" && row.kind === "audio");
    const levels = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(levels);
    const db = (hz: number) => {
      const bin = Math.round(hz * analyser.fftSize / audio.sampleRate);
      return Math.max(-120, ...levels.slice(bin - 1, bin + 2));
    };
    const background = db(730);
    const observed = async (tile: CameraReceiver) => ({ ...await videoSample(tile.consumer, "inbound"),
      source: tile.consumer.producerId, playing: !tile.playbackFailed && !tile.element.paused && tile.element.videoWidth > 0 });
    return { person, connection: transport.connectionState, packets: Number(inbound?.packetsReceived ?? 0), bytes: Number(inbound?.bytesReceived ?? 0),
      ...(camera && { camera: await observed(camera) }), ...(secondCamera && { secondCamera: await observed(secondCamera) }),
      twoTones: db(440) > -60 && db(990) > -60 && Math.min(db(440), db(990)) > background + 10 };
  }));
}

const measuredPairs = new WeakMap<types.Transport, string>();

/** Keep candidate IDs and addresses inside each browser. Consent checks can temporarily report the selected pair as in progress. */
export async function mediaPaths(expectedAddress: string, boundary?: "before" | "after") {
  const deadline = performance.now() + 8_000;
  const transports = [...listeners].map(([person, entry]) => ({ person, direction: "recv", transport: entry.transport }));
  if (sender) transports.push({ person: sender.person, direction: "send", transport: sender.transport });
  return Promise.all(transports.map(async ({ person, direction, transport }) => {
    let initialPair = measuredPairs.get(transport);
    for (;;) {
      const stats = await transport.getStats();
      const selected = [...stats.values()].find(row => row.type === "transport" && row.selectedCandidatePairId);
      const pair = selected && stats.get(selected.selectedCandidatePairId);
      const remote = pair && stats.get(pair.remoteCandidateId);
      if (boundary === "before" && !initialPair && pair) {
        initialPair = pair.id;
        measuredPairs.set(transport, pair.id);
      }
      const path = { person, direction, pairState: pair?.state ?? "unavailable", protocol: remote?.protocol ?? "unavailable",
        matchesAddress: Boolean(remote && remote.address === expectedAddress), matchesOffer: selectedOffer(issuedCandidates.get(transport) ?? [], remote, expectedAddress), port: remote?.port,
        samePair: Boolean(pair && initialPair === pair.id), connection: transport.connectionState };
      if (!boundary || performance.now() >= deadline || (initialPair && pair && !path.samePair)
        || (path.samePair && path.pairState === "succeeded" && path.connection === "connected")) return path;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }));
}

export function close() { for (const transport of owned) transport.close(); return audio.close(); }
