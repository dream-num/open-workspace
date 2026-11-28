import { Device, type types } from "mediasoup-client";
import type { SignalingMethod, SignalingPayloads } from "@open-workspace/core/call-signaling";

declare function signal<M extends SignalingMethod>(person: number, method: M, input: SignalingPayloads[M]["request"]): Promise<SignalingPayloads[M]["result"]>;

const audio = new AudioContext();
const listeners = new Map<number, { consumer: types.Consumer; analyser: AnalyserNode; element: HTMLAudioElement }>();
const owned: types.Transport[] = [];

async function connect(person: number, capabilities: types.RtpCapabilities, direction: "send" | "recv") {
  const device = await Device.factory();
  await device.load({ routerRtpCapabilities: capabilities });
  const { transport: description } = await signal(person, "transport.create", {
    direction, ...(direction === "recv" ? { rtpCapabilities: device.recvRtpCapabilities } : {}),
  });
  const options = description as unknown as types.TransportOptions;
  const transport = direction === "send" ? device.createSendTransport(options) : device.createRecvTransport(options);
  owned.push(transport);
  transport.on("connect", ({ dtlsParameters }, done, failed) => {
    signal(person, "transport.connect", { transport: transport.id, dtlsParameters }).then(done, failed);
  });
  return { transport, port: description.iceCandidates[0].port };
}

export async function publish(capabilities: types.RtpCapabilities) {
  await audio.resume();
  const destination = audio.createMediaStreamDestination();
  const gain = audio.createGain();
  gain.gain.value = 0.15;
  gain.connect(destination);
  for (const frequency of [440, 990]) {
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start();
  }
  const { transport } = await connect(0, capabilities, "send");
  transport.on("produce", ({ rtpParameters }, done, failed) => {
    signal(0, "producer.create", { transport: transport.id, source: "microphone", rtpParameters }).then(({ producer }) => done({ id: producer }), failed);
  });
  return (await transport.produce({ track: destination.stream.getAudioTracks()[0] })).id;
}

export async function listen(person: number, capabilities: types.RtpCapabilities, producer: string) {
  await audio.resume();
  const { transport, port } = await connect(person, capabilities, "recv");
  const { consumer: view } = await signal(person, "consumer.create", { producer, transport: transport.id });
  const consumer = await transport.consume({ id: view.id, producerId: producer, kind: view.kind, rtpParameters: view.rtpParameters as types.RtpParameters });
  const stream = new MediaStream([consumer.track]);
  const element = document.createElement("audio");
  element.srcObject = stream;
  element.volume = 0;
  await element.play();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 2048;
  audio.createMediaStreamSource(stream).connect(analyser);
  listeners.set(person, { consumer, analyser, element });
  await signal(person, "consumer.resume", { consumer: view.id });
  return port;
}

export async function sample() {
  return Promise.all([...listeners].map(async ([person, { consumer, analyser }]) => {
    const report = await consumer.getStats();
    const inbound = [...report.values()].find(row => row.type === "inbound-rtp" && row.kind === "audio");
    const levels = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(levels);
    const db = (hz: number) => {
      const bin = Math.round(hz * analyser.fftSize / audio.sampleRate);
      return Math.max(-120, ...levels.slice(bin - 1, bin + 2));
    };
    const background = db(730);
    return { person, packets: Number(inbound?.packetsReceived ?? 0), bytes: Number(inbound?.bytesReceived ?? 0),
      twoTones: db(440) > -60 && db(990) > -60 && Math.min(db(440), db(990)) > background + 10 };
  }));
}

export function close() { for (const transport of owned) transport.close(); return audio.close(); }
