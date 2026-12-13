import { Device, type types } from "mediasoup-client";
import { candidatesFor, selectedOffer, type RouteProfile } from "./meet-network-path.ts";
import { hasVideoCounters } from "./meet-video-sample.ts";
import { watchCameraUplink } from "../../modules/meet/client/call/camera-uplink.ts";
import { bufferScreen, galleryPlayback } from "../../modules/meet/client/call/gallery.ts";
import { cameraProfile, priorityProfile } from "../../modules/meet/client/call/camera-layers.ts";
import { videoConstraints } from "../../modules/meet/client/call/devices.ts";
import type { SignalingMethod, SignalingPayloads } from "@open-workspace/core/call-signaling";

declare function signal<M extends SignalingMethod>(person: number, method: M, input: SignalingPayloads[M]["request"]): Promise<SignalingPayloads[M]["result"]>;

const audio = new AudioContext();
interface CameraReceiver { consumer: types.Consumer; element: HTMLVideoElement; playbackFailed: boolean }
interface Published { audio: string; camera?: string; port: number }
const issuedCandidates = new WeakMap<types.Transport, types.IceCandidate[]>();
const listeners = new Map<number, { consumer: types.Consumer; transport: types.Transport; analyser: AnalyserNode; element: HTMLMediaElement; camera?: CameraReceiver; secondCamera?: CameraReceiver }>();
const owned: types.Transport[] = [];
const controllers = new WeakMap<types.Producer, ReturnType<typeof watchCameraUplink>>();
const sendTransports = new Map<number, types.Transport>();
const stageCameras = new Map<number, types.Producer>();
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

let stageCapture: Promise<MediaStream> | undefined;
const microphone = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** Measure only the injected camera before cloning it for the independent WebRTC encoders. */
export async function startStageCamera() {
  if (location.hostname !== "127.0.0.1") throw new Error("Only local simulated capture is supported.");
  stageCapture ??= navigator.mediaDevices.getUserMedia({ audio: microphone, video: videoConstraints() });
  await stageCapture;
}

export async function previewStageCamera() {
  await startStageCamera();
  const preview = document.createElement("video");
  preview.muted = preview.playsInline = true;
  preview.srcObject = await stageCapture!;
  document.body.append(preview);
  try {
    await preview.play();
    const before = preview.getVideoPlaybackQuality().totalVideoFrames;
    const start = performance.now();
    await new Promise(resolve => setTimeout(resolve, 5000));
    return { height: preview.videoHeight, fps: (preview.getVideoPlaybackQuality().totalVideoFrames - before) * 1000 / (performance.now() - start) };
  } finally {
    preview.srcObject = null;
    preview.remove();
  }
}

export async function publish(person: number, capabilities: types.RtpCapabilities, includeCamera: boolean, route: RouteProfile, screen = false, thumbnail = false, hd = false, single = false, nativeCamera = false, h264 = false, { localFloor = false, control = false } = {}): Promise<Published> {
  // The injected WAV loops on Chrome's native capture device independently of renderer/Web Audio scheduling.
  const capture = () => navigator.mediaDevices.getUserMedia({ audio: microphone,
    video: includeCamera && !screen && (!thumbnail || nativeCamera) && videoConstraints() });
  // Share only the test input within a page. Each stage publisher negotiates and encodes its own tracks.
  const stream = thumbnail ? (await (stageCapture ??= capture())).clone() : await capture();
  if (screen || (thumbnail && !nativeCamera)) {
    // Share a changing synthetic desktop. Never capture the operator's windows during a load test.
    const canvas = document.createElement("canvas");
    canvas.width = thumbnail && !hd ? 320 : 1280;
    canvas.height = thumbnail && !hd ? 180 : 720;
    const context = canvas.getContext("2d")!;
    setInterval(() => {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = thumbnail ? `hsl(${person * 37 % 360} 65% 45%)` : "#3367d6";
      if (thumbnail) context.fillText(String(person), 8, 20);
      context.fillRect(0, 100, Math.round(performance.now() / 10) % canvas.width, 100);
    }, hd ? 1000 / 30 : 100);
    stream.addTrack(canvas.captureStream(hd ? undefined : 10).getVideoTracks()[0]);
  }
  const { transport, port } = await connect(person, capabilities, "send", route);
  if (hd) sendTransports.set(person, transport);
  transport.on("produce", ({ kind, rtpParameters, appData }, done, failed) => {
    signal(person, "producer.create", { transport: transport.id, source: kind === "audio" ? "microphone" : screen || appData.screen ? "screen" : "camera", rtpParameters }).then(({ producer }) => done({ id: producer }), failed);
  });
  const producer = await transport.produce({ track: stream.getAudioTracks()[0], ...(hd && !control && priorityProfile()) });
  const video = stream.getVideoTracks()[0];
  const device = await probed!;
  const codecs = device.sendRtpCapabilities.codecs;
  const profile = hd ? cameraProfile("camera", device.handlerName,
    h264 ? codecs : codecs?.filter(item => item.mimeType.toLowerCase() === "video/vp8"), video.getSettings(), navigator.hardwareConcurrency) : undefined;
  if (h264 && profile?.codec.mimeType.toLowerCase() !== "video/h264") throw new Error("No negotiated H.264 camera codec");
  // A loopback-only diagnostic isolates the estimator. Never change the meeting policy or remote generators.
  if (localFloor && profile) {
    if (location.hostname !== "127.0.0.1" || !nativeCamera || !h264) throw new Error("Local H.264 diagnostic only");
    Object.assign(profile.codecOptions, { videoGoogleMinBitrate: 1000 });
  }
  const settings = single && profile ? { codec: profile.codec, codecOptions: profile.codecOptions } : profile;
  const camera = includeCamera ? await transport.produce({ track: video, ...settings }) : undefined;
  if (hd && !single && camera?.rtpParameters.encodings?.length !== 2) throw new Error("The HD drill needs two real camera encodings.");
  if (hd && camera) stageCameras.set(person, camera);
  if (hd && camera && !single && !localFloor && !control) controllers.set(camera, watchCameraUplink(camera));
  sender = { person, transport, producer, camera };
  return { audio: producer.id, port, ...(camera && { camera: camera.id }) };
}

const videoSeries = new WeakMap<types.Consumer | types.Producer, { id: string; generation: number }>();

async function videoSample(track: types.Producer | types.Consumer, direction: "outbound" | "inbound", shared?: RTCStatsReport) {
  const stats = shared ?? await track.getStats();
  const row = [...stats.values()].find(entry => entry.type === direction + "-rtp" && entry.kind === "video" &&
    (!shared || entry.trackIdentifier === track.track?.id));
  let series = videoSeries.get(track);
  if (row && row.id !== series?.id) {
    series = { id: row.id, generation: (series?.generation ?? 0) + 1 };
    videoSeries.set(track, series);
  }
  return { sampledAt: shared && row ? row.timestamp : performance.now(), series: row ? series!.generation : null,
    packets: direction === "inbound" ? row?.packetsReceived : row?.packetsSent,
    bytes: direction === "inbound" ? row?.bytesReceived : row?.bytesSent,
    ...(direction === "inbound" && { lost: row?.packetsLost, jitter: row?.jitter, freezes: row?.freezeCount, freezeSeconds: row?.totalFreezesDuration, dropped: row?.framesDropped, received: row?.framesReceived,
      nacks: row?.nackCount, plis: row?.pliCount, retransmitted: row?.retransmittedPacketsReceived,
      decodeSeconds: row?.totalDecodeTime, bufferSeconds: row?.jitterBufferDelay, emitted: row?.jitterBufferEmittedCount,
      decoder: row?.decoderImplementation, efficient: row?.powerEfficientDecoder }),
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

/** Inject a main-RID outage without muting the microphone or stopping capture. */
export async function stageHighLayer(person: number, active: boolean) {
  const camera = stageCameras.get(person);
  const sender = camera?.rtpSender;
  if (!sender || location.hostname !== "127.0.0.1") throw new Error("Only local simulated senders are supported.");
  const parameters = sender.getParameters();
  const high = parameters.encodings.find(row => row.rid === camera.rtpParameters.encodings?.[1]?.rid);
  if (!high || parameters.encodings.length !== 2) throw new Error("Expected a simulcast camera.");
  high.active = active;
  await sender.setParameters(parameters);
}

export function stageStats() {
  return Promise.all([...stageCameras].map(async ([person, camera]) => {
    const stats = await camera.getStats();
    const layers = [...stats.values()].filter(row => row.type === "outbound-rtp" && row.kind === "video");
    // A disabled layer retains its last dimensions. Match the negotiated RID even before its first frame.
    const rid = camera.rtpParameters.encodings?.at(-1)?.rid;
    const main = layers.length === 1 && !rid ? layers[0] : layers.find(row => rid && row.rid === rid);
    const capture = main?.mediaSourceId && stats.get(main.mediaSourceId);
    const remote = main?.remoteId && stats.get(main.remoteId);
    const selected = main?.transportId && stats.get(main.transportId)?.selectedCandidatePairId;
    const pair = selected ? stats.get(selected) : [...stats.values()].find(row => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
    const feedback = layers.flatMap(layer => {
      const report = layer.remoteId && stats.get(layer.remoteId);
      return report ? [{ id: report.id, count: report.roundTripTimeMeasurements, totalSeconds: report.totalRoundTripTime }] : [];
    });
    const controller = controllers.get(camera);
    return { person, feedback, desktop: desktopSources.get(person), trials: controller?.trials ?? 0, budget: controller?.level ?? 0, limited: controller?.limited ?? false, holds: controller?.holds ?? 0,
      restored: !!controller?.holds && !controller.limited, height: main?.frameHeight ?? 0, frames: main?.framesEncoded ?? 0, sampledAt: main?.timestamp ?? 0,
      captured: capture?.frames, sent: main?.packetsSent, sendBytes: main?.bytesSent, sendDelay: main?.totalPacketSendDelay,
      encodeSeconds: main?.totalEncodeTime, keyFrames: main?.keyFramesEncoded, pli: main?.pliCount, upstreamLost: remote?.packetsLost,
      availableKbps: pair?.availableOutgoingBitrate === undefined ? undefined : Math.round(pair.availableOutgoingBitrate / 1000),
      roundTripMs: pair?.currentRoundTripTime === undefined ? undefined : Math.round(1000 * pair.currentRoundTripTime),
      id: main?.id, reason: main?.qualityLimitationReason, layers: layers.length, encoder: main?.encoderImplementation, scalability: main?.scalabilityMode,
      targetKbps: main?.targetBitrate === undefined ? undefined : Math.round(main.targetBitrate / 1000), codec: main?.codecId && stats.get(main.codecId)?.mimeType };
  }));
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

let sink: Worker | undefined;
export function isolateVideo() {
  if (location.hostname !== "127.0.0.1" || !globalThis.RTCRtpScriptTransform) throw new Error("Local encoded video support required.");
  sink = new Worker("/frame-sink.js");
}

export async function encodedFrames() {
  if (!sink) throw new Error("No diagnostic sink");
  const worker = sink;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing frame counts")), 5000);
    worker.onmessage = event => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.postMessage("read");
  });
}

function observeVideo(primary: boolean) {
  if (!sink) return;
  const worker = sink;
  return (receiver: RTCRtpReceiver) => {
    receiver.transform = new RTCRtpScriptTransform(worker, { primary });
  };
}

export async function listen(person: number, capabilities: types.RtpCapabilities, published: Published, route: RouteProfile, extraCamera?: string) {
  await audio.resume();
  const { transport, port } = await connect(person, capabilities, "recv", route);
  async function receive(producer: string) {
    const { consumer: view } = await signal(person, "consumer.create", { producer, transport: transport.id });
    return transport.consume({ id: view.id, producerId: producer, kind: view.kind,
      onRtpReceiver: view.kind === "video" ? observeVideo(true) : undefined, rtpParameters: view.rtpParameters as types.RtpParameters });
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

// Additional subscriptions use the original receiver transport, as they do on the page.
const gallery = new Map<types.Transport, types.Consumer[]>();
export async function addGallery(person: number, sources: string[], batch = false, stagger = false) {
  const { transport } = listeners.get(person)!;
  const tracks = gallery.get(transport) ?? [];
  gallery.set(transport, tracks);
  // Preserve signaling order. mediasoup-client groups same-turn consume calls into one negotiation.
  const pending: types.ConsumerOptions[] = [];
  for (const producer of sources) {
    const { consumer: view } = await signal(person, "consumer.create", { producer, transport: transport.id });
    pending.push({ id: view.id, producerId: producer, kind: view.kind,
      onRtpReceiver: view.kind === "video" ? observeVideo(false) : undefined, rtpParameters: view.rtpParameters as types.RtpParameters });
    if (!batch || pending.length === sources.length) {
      const consumers = await Promise.all(pending.map(options => transport.consume(options)));
      pending.length = 0;
      for (const track of consumers) await play(track);
    }
  }
  async function play(track: types.Consumer) {
    tracks.push(track);
    const stream = new MediaStream([track.track]);
    if (track.kind === "audio") {
      audio.createMediaStreamSource(stream).connect(audio.createAnalyser());
    } else {
      // The primary already plays on browser timing. Spread the eight extra
      // cameras over part of a 5 fps frame interval in the diagnostic only.
      if (stagger && track.rtpReceiver && "jitterBufferTarget" in track.rtpReceiver) {
        const index = tracks.filter(row => row.kind === "video").length - 1;
        track.rtpReceiver.jitterBufferTarget = 40 + index * 10;
      }
      const video = document.createElement("video");
      video.muted = video.playsInline = true;
      video.width = 120;
      video.srcObject = stream;
      document.body.append(video);
      void video.play().catch(() => undefined);
    }
    await signal(person, "consumer.resume", { consumer: track.id });
  }
}

const adaptive = new Map<number, ReturnType<typeof galleryPlayback>>();
const desktopSources = new Map<number, { draws: number; maxGapMs: number }>();
const sharedScreens = new Map<number, CameraReceiver>();

export async function shareDesktop(person: number) {
  // Only synthetic pixels are captured. A moving bar distinguishes a live share from a still image.
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext("2d")!;
  const transport = sendTransports.get(person)!;
  // Drive one capture per draw instead of letting two independent 5 Hz clocks beat.
  const track = canvas.captureStream(0).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  const source = { draws: 0, maxGapMs: 0 };
  desktopSources.set(person, source);
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    source.maxGapMs = Math.max(source.maxGapMs, Math.round(now - last));
    source.draws++;
    last = now;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 640, 360);
    context.fillStyle = "#3367d6";
    context.fillRect(0, 60, Math.round(performance.now() / 10) % 640, 100);
    track.requestFrame();
  }, 200);
  transport.observer.once("close", () => {
    clearInterval(timer);
    desktopSources.delete(person);
  });
  const producer = await transport.produce({ track, appData: { screen: true }, ...priorityProfile() });
  return producer.id;
}

export async function protectGallery(person: number, desktop?: string) {
  const { transport, camera } = listeners.get(person)!;
  const policy = galleryPlayback();
  policy.add(camera!.consumer, "camera");
  for (const tile of gallery.get(transport) ?? []) {
    if (tile.kind === "video") policy.add(tile, "camera");
  }
  if (policy.size !== 9) throw new Error("Expected a nine-camera gallery");
  adaptive.set(person, policy);
  if (!desktop) return;
  const { consumer: view } = await signal(person, "consumer.create", { producer: desktop, transport: transport.id });
  const consumer = await transport.consume({ id: view.id, producerId: desktop, kind: view.kind,
    rtpParameters: view.rtpParameters as types.RtpParameters });
  const element = document.createElement("video");
  element.muted = element.playsInline = true;
  element.width = 320;
  element.srcObject = new MediaStream([consumer.track]);
  document.body.append(element);
  bufferScreen(consumer);
  const screen = { consumer, element, playbackFailed: false };
  sharedScreens.set(person, screen);
  await signal(person, "consumer.resume", { consumer: consumer.id });
  void element.play().catch(() => { screen.playbackFailed = true; });
}

function galleryStats(transport: types.Transport, stats: RTCStatsReport, policy?: ReturnType<typeof galleryPlayback>) {
  const inbound = new Map([...stats.values()].filter(row => row.type === "inbound-rtp").map(row => [row.trackIdentifier, row]));
  return (gallery.get(transport) ?? []).map(track => {
    const row = inbound.get(track.track.id);
    return { id: track.id, kind: track.kind, paused: track.paused || !!policy?.held(track), concealed: row?.concealedSamples, series: row?.id, packets: row?.packetsReceived ?? 0, bytes: row?.bytesReceived ?? 0,
      target: track.rtpReceiver?.jitterBufferTarget ?? undefined,
      decoded: (track.kind === "audio" ? row?.totalSamplesReceived : row?.framesDecoded) ?? 0, height: row?.frameHeight, freezes: row?.freezeCount };
  });
}

export async function sample(only?: number, stage = false) {
  const group = [...listeners].filter(([person]) => only === undefined || person === only);
  return Promise.all(group.map(async ([person, { consumer, transport, analyser, camera, secondCamera }]) => {
    // Take a single native snapshot of all the stage receiver's tracks, including its primary pair.
    const report = stage ? await transport.getStats() : await consumer.getStats();
    const inbound = [...report.values()].find(row => row.type === "inbound-rtp" && row.kind === "audio" &&
      (!stage || row.trackIdentifier === consumer.track.id));
    const policy = adaptive.get(person);
    const screen = sharedScreens.get(person);
    const levels = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(levels);
    const db = (hz: number) => {
      const bin = Math.round(hz * analyser.fftSize / audio.sampleRate);
      return Math.max(-120, ...levels.slice(bin - 1, bin + 2));
    };
    const background = db(730);
    const observed = async (tile: CameraReceiver) => {
      const quality = stage && tile.element.getVideoPlaybackQuality?.();
      return { ...await videoSample(tile.consumer, "inbound", stage ? report : undefined),
        presented: quality ? quality.totalVideoFrames - quality.droppedVideoFrames : undefined,
        source: tile.consumer.producerId, playing: !tile.playbackFailed && !tile.element.paused && tile.element.videoWidth > 0 };
    };
    const tiles = stage ? galleryStats(transport, report, policy) : undefined;
    // Read the interval under the old policy before making the next playout decision.
    const paused = policy?.paused;
    policy?.update(report);
    return { person, connection: transport.connectionState, lost: inbound?.packetsLost, jitter: inbound?.jitter, packets: Number(inbound?.packetsReceived ?? 0), bytes: Number(inbound?.bytesReceived ?? 0),
      ...(stage && { tiles }),
      ...(policy && { paused, nextPaused: policy.paused, level: policy.level,
        samples: inbound?.totalSamplesReceived, concealed: inbound?.concealedSamples, audioSeries: inbound?.id }),
      ...(screen && { screen: await observed(screen) }),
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

declare function appendProgram(data: string): Promise<void>;
let stopMix: (() => void) | undefined;

/** Compose only the synthetic tracks already delivered to the chosen receiver page. */
export function startProgram(mimeType: string) {
  const group = [...listeners.values()].slice(0, 4);
  const tiles = group.flatMap(row => [row.secondCamera, row.camera]).filter((tile): tile is CameraReceiver => !!tile);
  if (!tiles.length || !MediaRecorder.isTypeSupported(mimeType)) throw new Error("The program needs video and H.264/AAC capture.");
  const surface = document.createElement("canvas");
  surface.width = 1280;
  surface.height = 720;
  const context = surface.getContext("2d")!;
  const timer = setInterval(() => {
    context.drawImage(tiles[0].element, 0, 0, surface.width, surface.height);
    // In the mixed fixture the synthetic desktop fills the program, with the camera inset.
    if (tiles[1]) context.drawImage(tiles[1].element, 944, 524, 320, 180);
  }, 50);
  const output = surface.captureStream(20);
  const audioOut = audio.createMediaStreamDestination();
  const gain = audio.createGain();
  gain.gain.value = 1 / group.length;
  gain.connect(audioOut);
  for (const entry of group) entry.analyser.connect(gain);
  output.addTrack(audioOut.stream.getAudioTracks()[0]);
  const options = { mimeType, videoKeyFrameIntervalDuration: 1000 };
  const recorder = new MediaRecorder(output, options);
  let writes = Promise.resolve();
  recorder.ondataavailable = event => {
    if (!event.data.size) return;
    writes = writes.then(async () => {
      const data = new Uint8Array(await event.data.arrayBuffer());
      let text = "";
      for (let offset = 0; offset < data.length; offset += 8192) text += String.fromCharCode(...data.subarray(offset, offset + 8192));
      await appendProgram(btoa(text));
    });
  };
  stopMix = () => {
    clearInterval(timer);
    recorder.ondataavailable = null;
    if (recorder.state !== "inactive") recorder.stop();
    for (const entry of group) entry.analyser.disconnect(gain);
    gain.disconnect();
    for (const track of output.getTracks()) track.stop();
  };
  recorder.start(1000);
}

export function stopProgram() { stopMix?.(); stopMix = undefined; }
