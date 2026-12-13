import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import { watchPrimary } from "./camera-layers.ts";
import { EngineRefusal, type EngineConsumer, type EngineEntry, type EngineExit, type EngineProducer, type EnginePipe, type EngineRoom, type EngineTransport, type MediaEngine } from "./engine.ts";

/*
 * The engine on mediasoup (RTC-003, RTC-030 to RTC-033), written against the pinned version's own declarations. A
 * room receives tracks on one Router and can forward them to local receiver Routers. The native workers handle RTP.
 *
 * - The Router speaks the codecs of the published matrix (platform/core/src/call-signaling.ts, `CALL_CODECS`) and no
 *   other. mediasoup does not transcode: `canConsume` is what says whether a receiver can use a producer.
 * - With `ports` as one number, each worker listens through a WebRtcServer on that port plus its index, UDP and TCP:
 *   a few fixed ports, which is what most firewalls and containers need (RTC-033). With a range, every transport
 *   takes a port of its own from it.
 * - A consumer is made paused and is resumed by the receiver (RTC-030).
 * - An exit to a recorder (R5; RTC-038) is a PlainTransport bound to `listenIp`, connected to the recorder's address
 *   without comedia, RTCP on its own port as FFmpeg's RTP input expects, with SRTP when a key is given, and a paused
 *   consumer on it with the Router's own capabilities: what the producer sends, untranscoded.
 */

export interface MediasoupOptions {
  /** How many workers; one per CPU core at most is of use. */
  workers: number;
  /** The address the workers bind. */
  listenIp: string;
  /** The address clients reach, when it differs from the one bound: a public address in front of a private one. */
  announcedAddress?: string;
  /** One port, for a WebRtcServer per worker from it on, or a range `[first, last]` for a port per transport. */
  ports: number | [number, number];
  /** Receive queue bytes per shared worker UDP socket. Leave per-transport sockets at the system default. */
  sharedUdpReceiveBytes?: number;
  /** Where mediasoup's own lines go; nothing of a session's keys is in them at this level. */
  log?: (line: string) => void;
}

/** The Router's codecs: Opus, VP8, and H.264 constrained baseline as browsers offer it (packetization mode 1). */
export const routerCodecs: types.RouterRtpCodecCapability[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90000 },
  { kind: "video", mimeType: "video/H264", clockRate: 90000, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 } },
];

/** mediasoup throws a TypeError or an UnsupportedError for parameters it will not take: the caller's mistake. */
async function asked<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    const name = (error as Error)?.name;
    if (error instanceof TypeError || name === "UnsupportedError" || name === "InvalidStateError") throw new EngineRefusal((error as Error).message);
    throw error;
  }
}

type Mirror = (id: string) => Promise<() => void>;
interface NativeRoom extends EngineRoom {
  router: types.Router;
  forward(id: string, destination: types.Router): Promise<() => void>;
  createTransport(onClose: (reason: string) => void, worker?: number, forward?: Mirror): Promise<EngineTransport>;
}
interface NativeEngine extends MediaEngine {
  createRoom(worker: number, lost: (reason: string) => void, reservePipe?: (worker: number) => () => void): Promise<NativeRoom>;
}

export function createMediasoupEngine(options: MediasoupOptions): Promise<MediaEngine> {
  return nativeEngine(options);
}

async function nativeEngine(options: MediasoupOptions): Promise<NativeEngine> {
  const pool: { worker: types.Worker; server?: types.WebRtcServer; lost: Set<(reason: string) => void> }[] = [];
  const listen = (port?: number): types.TransportListenInfo[] => (["udp", "tcp"] as const).map((protocol) => ({
    ...(protocol === "udp" && port !== undefined && options.sharedUdpReceiveBytes && { recvBufferSize: options.sharedUdpReceiveBytes }),
    protocol, ip: options.listenIp, ...(options.announcedAddress ? { announcedAddress: options.announcedAddress } : {}), ...(port !== undefined ? { port } : {}),
  }));
  try {
    for (let index = 0; index < options.workers; index++) {
      const worker = await mediasoup.createWorker({
        logLevel: "warn",
        ...(Array.isArray(options.ports) ? { rtcMinPort: options.ports[0], rtcMaxPort: options.ports[1] } : {}),
      });
      const entry: (typeof pool)[number] = { worker, lost: new Set() };
      pool.push(entry);
      worker.on("died", (error) => {
        options.log?.(`A media worker died: ${error.message}`);
        for (const tell of [...entry.lost]) tell("worker_died");
        entry.lost.clear();
      });
      if (!Array.isArray(options.ports)) entry.server = await worker.createWebRtcServer({ listenInfos: listen(options.ports + index) });
    }
  } catch (error) {
    for (const { worker } of pool) worker.close();
    throw error;
  }

  const monitors = new WeakMap<EngineProducer, ReturnType<typeof watchPrimary>>();
  const producerOf = (made: types.Producer): EngineProducer => ({
    id: made.id, kind: made.kind,
    pause: () => made.pause(), resume: () => made.resume(), close: () => made.close(),
  });
  const consumerOf = (made: types.Consumer): EngineConsumer => ({
    id: made.id, kind: made.kind, rtpParameters: made.rtpParameters as EngineConsumer["rtpParameters"],
    get layers() {
      if (made.type !== "simulcast") return;
      return { selected: made.currentLayers?.spatialLayer, preferred: made.preferredLayers?.spatialLayer, scores: made.score.producerScores };
    },
    resume: () => made.resume(), close: () => made.close(),
  });
  function transportOf(made: types.WebRtcTransport, mirror?: Mirror): EngineTransport {
    // The first simulcast camera receives the high layer. Other cameras share the
    // thumbnail budget on this transport. Single-encoding screens are unaffected.
    const cameras = new Set<types.Consumer>();
    const sources = new WeakMap<types.Consumer, EngineProducer>();
    return {
      id: made.id,
      iceParameters: made.iceParameters as unknown as EngineTransport["iceParameters"],
      iceCandidates: made.iceCandidates as unknown as EngineTransport["iceCandidates"],
      dtlsParameters: made.dtlsParameters as unknown as EngineTransport["dtlsParameters"],
      connect: (dtlsParameters) => asked(() => made.connect({ dtlsParameters: dtlsParameters as unknown as types.DtlsParameters })),
      restartIce: async () => await made.restartIce() as unknown as EngineTransport["iceParameters"],
      async produce({ kind, rtpParameters, paused }) {
        // A gallery opening several tiles at once should not make each viewer trigger another key frame.
        const rtp = rtpParameters as unknown as types.RtpParameters;
        const layered = kind === "video" && (rtp.encodings?.length ?? 0) > 1;
        const native = await asked(() => made.produce({ kind, rtpParameters: rtp, paused, ...(layered && { keyFrameRequestDelay: 250 }) }));
        const producer = producerOf(native);
        const [low, high] = rtp.encodings ?? [];
        if (layered && rtp.encodings?.length === 2 && low.rid && high.rid) {
          monitors.set(producer, watchPrimary(native, low.rid, high.rid));
        }
        return producer;
      },
      async consume({ producer, rtpCapabilities }) {
        const release = await mirror?.(producer.id);
        try {
          const consumer = await asked(() => made.consume({ producerId: producer.id, rtpCapabilities: rtpCapabilities as unknown as types.RtpCapabilities, paused: true }));
          if (release) consumer.observer.once("close", release);
          if (consumer.type === "simulcast" && consumer.kind === "video") {
            cameras.add(consumer);
            sources.set(consumer, producer);
            // Give the primary stream first choice when all thumbnails compete for the same estimate.
            const promote = async (next: types.Consumer) => {
              await next.setPriority(2);
              await next.setPreferredLayers({ spatialLayer: 1 });
              monitors.get(sources.get(next)!)?.(next);
            };
            consumer.observer.once("close", () => {
              const first = cameras.values().next().value === consumer;
              cameras.delete(consumer);
              const next = cameras.values().next().value;
              if (first && next && !made.closed) void promote(next).catch(() => undefined);
            });
            try {
              if (cameras.size === 1) {
                await consumer.setPriority(2);
                monitors.get(producer)?.(consumer);
              } else await consumer.setPreferredLayers({ spatialLayer: 0 });
            } catch (error) { consumer.close(); throw error; }
          }
          return consumerOf(consumer);
        } catch (error) { release?.(); throw error; }
      },
      close: () => made.close(),
    };
  }

  // What browsers are told: the announced address, or the one bound when it is a particular one (RTC-033).
  const addresses = options.announcedAddress ? [options.announcedAddress] : options.listenIp === "0.0.0.0" || options.listenIp === "::" ? [] : [options.listenIp];
  const ports = Array.isArray(options.ports) ? { first: options.ports[0], last: options.ports[1] } : { first: options.ports, last: options.ports + pool.length - 1 };
  return {
    name: "mediasoup", version: mediasoup.version, workers: pool.length, available: index => !pool[index].worker.closed,
    network: { listenIp: options.listenIp, addresses, protocols: ["udp", "tcp"], ports, webRtcServer: !Array.isArray(options.ports) },
    async createRoom(index, lost, reservePipe = () => () => {}) {
      const entry = pool[index];
      if (!entry || entry.worker.closed) throw new Error("That media worker is gone.");
      const router = await entry.worker.createRouter({ mediaCodecs: routerCodecs });
      entry.lost.add(lost);
      let closed = false;
      const additional = new Map<number, Promise<types.Router>>();
      const mirrors = new Map<types.Router, Map<string, { pipe: Promise<types.Consumer>; subscribers: number }>>();
      function receiverRouter(worker: number) {
        if (worker === index) return Promise.resolve(router);
        const existing = additional.get(worker);
        if (existing) return existing;
        const target = pool[worker];
        const pending = target.worker.createRouter({ mediaCodecs: routerCodecs }).then(made => {
          if (closed || target.worker.closed) { made.close(); throw new Error("This room has ended."); }
          target.lost.add(lost);
          return made;
        }).catch(error => { additional.delete(worker); throw error; });
        additional.set(worker, pending);
        return pending;
      }
      async function mirror(id: string, destination: types.Router, secure = false) {
        let sources = mirrors.get(destination);
        if (!sources) { sources = new Map(); mirrors.set(destination, sources); }
        let shared = sources.get(id);
        if (!shared) {
          const releaseCapacity = reservePipe(index);
          const forget = () => { releaseCapacity(); sources.delete(id); };
          // Even loopback UDP can lose packets under load. A missing fragment on this
          // shared hop affects every viewer, before WebRTC can repair downstream loss.
          const pipe = router.pipeToRouter({ producerId: id, router: destination, keepId: true, listenInfo: { protocol: "udp", ip: "127.0.0.1" }, enableSctp: false, enableSrtp: secure, enableRtx: true })
            .then(({ pipeConsumer }) => {
              if (!pipeConsumer || pipeConsumer.closed) throw new Error("The source track closed while it was forwarded.");
              pipeConsumer.observer.once("close", forget);
              return pipeConsumer;
            }).catch(error => { forget(); throw error; });
          shared = { pipe, subscribers: 0 };
          sources.set(id, shared);
        }
        shared.subscribers++;
        const pipe = await shared.pipe;
        // A failed layer selection closes the consumer and also unwinds consume().
        let released = false;
        return () => {
          if (released) return;
          released = true;
          if (--shared.subscribers === 0) pipe.close();
        };
      }
      const room: NativeRoom = {
        router, forward: (id, destination) => mirror(id, destination, true),
        multipleWorkers: pool.length > 1,
        rtpCapabilities: router.rtpCapabilities as unknown as EngineRoom["rtpCapabilities"],
        async createTransport(onClose, worker = index, forward) {
          const destination = await receiverRouter(worker), server = pool[worker].server;
          const made = await destination.createWebRtcTransport(server
            ? { webRtcServer: server, enableUdp: true, enableTcp: true, preferUdp: true }
            : { listenInfos: listen(), enableUdp: true, enableTcp: true, preferUdp: true });
          made.on("dtlsstatechange", state => { if (state === "closed" || state === "failed") onClose("dtls_" + state); });
          return transportOf(made, forward ?? (worker === index ? undefined : id => mirror(id, destination)));
        },
        async createPipe() {
          const pipe = await router.createPipeTransport({
            listenInfo: { protocol: "udp", ip: options.listenIp }, enableSctp: false, enableSrtp: true, enableRtx: true,
          });
          const srtp = pipe.srtpParameters;
          if (!srtp || srtp.cryptoSuite !== "AEAD_AES_256_GCM") {
            pipe.close();
            throw new EngineRefusal("An encrypted inter-router transport is required.");
          }
          const result: EnginePipe = {
            offer: { ip: options.listenIp, port: pipe.tuple.localPort, srtp: { cryptoSuite: srtp.cryptoSuite, keyBase64: srtp.keyBase64 } },
            connect: peer => asked(() => pipe.connect({ ip: peer.ip, port: peer.port, srtpParameters: peer.srtp })),
            export: async id => consumerOf(await asked(() => pipe.consume({ producerId: id }))),
            import: async track => producerOf(await asked(() => pipe.produce({
              id: track.producerHandle, kind: track.kind, rtpParameters: track.rtpParameters as unknown as types.RtpParameters,
            }))),
          };
          return result;
        },
        async createExit({ producer, target, srtp }) {
          const plain = await router.createPlainTransport({
            listenInfo: { protocol: "udp", ip: options.listenIp },
            rtcpMux: target.rtcpPort === undefined, comedia: false,
            ...(srtp ? { enableSrtp: true, srtpCryptoSuite: srtp.cryptoSuite } : {}),
          });
          try {
            await asked(() => plain.connect({ ip: target.ip, port: target.port, ...(target.rtcpPort ? { rtcpPort: target.rtcpPort } : {}),
              ...(srtp ? { srtpParameters: { cryptoSuite: srtp.cryptoSuite, keyBase64: srtp.keyBase64 } } : {}) }));
            const consumer = await asked(() => plain.consume({ producerId: producer.id, rtpCapabilities: router.rtpCapabilities, paused: true }));
            const exit: EngineExit = {
              ...(srtp && plain.srtpParameters?.cryptoSuite === srtp.cryptoSuite && { sendSrtp: { cryptoSuite: srtp.cryptoSuite, keyBase64: plain.srtpParameters.keyBase64 } }),
              id: consumer.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters as EngineExit["rtpParameters"],
              async resume() { await consumer.resume(); if (consumer.kind === "video") await consumer.requestKeyFrame(); },
              close() { plain.close(); },
            };
            return exit;
          } catch (error) {
            plain.close();
            throw error;
          }
        },
        async createEntry({ source, kind, rtpParameters, srtp }) {
          const plain = await router.createPlainTransport({
            listenInfo: { protocol: "udp", ip: options.listenIp },
            rtcpMux: source.rtcpPort === undefined, comedia: false,
            ...(srtp ? { enableSrtp: true, srtpCryptoSuite: srtp.cryptoSuite } : {}),
          });
          try {
            await asked(() => plain.connect({ ip: source.ip, port: source.port, ...(source.rtcpPort ? { rtcpPort: source.rtcpPort } : {}),
              ...(srtp ? { srtpParameters: { cryptoSuite: srtp.cryptoSuite, keyBase64: srtp.keyBase64 } } : {}) }));
            const producer = await asked(() => plain.produce({ kind, rtpParameters: rtpParameters as unknown as types.RtpParameters }));
            const entry: EngineEntry = {
              id: plain.id,
              producer: producerOf(producer),
              target: { ip: options.announcedAddress ?? options.listenIp, port: plain.tuple.localPort, ...(plain.rtcpTuple ? { rtcpPort: plain.rtcpTuple.localPort } : {}) },
              ...(srtp && plain.srtpParameters?.cryptoSuite === srtp.cryptoSuite ? { sendSrtp: { cryptoSuite: srtp.cryptoSuite, keyBase64: plain.srtpParameters.keyBase64 } } : {}),
              close() { plain.close(); },
            };
            return entry;
          } catch (error) {
            plain.close();
            throw error;
          }
        },
        canConsume(producer, rtpCapabilities) {
          try { return router.canConsume({ producerId: producer.id, rtpCapabilities: rtpCapabilities as unknown as types.RtpCapabilities }); } catch { return false; }
        },
        close() {
          closed = true;
          entry.lost.delete(lost);
          router.close();
          for (const [worker, pending] of additional) {
            pool[worker].lost.delete(lost);
            void pending.then(made => made.close(), () => {});
          }
          additional.clear();
        },
      };
      return room;
    },
    async close() {
      for (const { worker, lost } of pool) { lost.clear(); worker.close(); }
    },
  };
}

/**
 * Two independent native SFU engines under one local control plane. The registry still
 * owns admissions, leases, producer handles and the epoch. Only SRTP and retransmissions
 * cross the engine boundary. The loopback pair accepts no client-supplied destinations.
 */
export async function createLoopbackCascade(port: number): Promise<MediaEngine> {
  const start = (ports: number) => nativeEngine({ workers: 1, listenIp: "127.0.0.1", ports });
  const origin = await start(port);
  const edge = await start(port + 1).catch(async error => { await origin.close(); throw error; });
  return {
    name: origin.name, version: origin.version, workers: 2,
    network: { ...origin.network!, ports: { first: port, last: port + 1 } },
    // The first receivers stay at the origin. Overflow goes only to the receiver SFU.
    available: (worker, receiving) => worker === (receiving ? 1 : 0) && (receiving ? edge : origin).available!(0, receiving),
    async createRoom(worker, lost, reserve) {
      if (worker !== 0) throw new EngineRefusal("The receiver cannot own a call.");
      const source = await origin.createRoom(0, lost, reserve);
      let pending: Promise<NativeRoom> | undefined;
      let closed = false;
      return {
        ...source,
        multipleWorkers: true,
        async createTransport(onClose, target = 0) {
          if (closed) throw new EngineRefusal("This call has ended.");
          if (target === 0) return source.createTransport(onClose);
          if (target !== 1) throw new EngineRefusal("Unknown receiver.");
          pending ??= edge.createRoom(0, lost).catch(error => { pending = undefined; throw error; });
          const receiver = await pending;
          if (closed) throw new EngineRefusal("This call has ended.");
          return receiver.createTransport(onClose, 0, id => source.forward(id, receiver.router));
        },
        close() {
          if (closed) return;
          closed = true;
          source.close();
          void pending?.then(receiver => receiver.close(), () => {});
        },
      };
    },
    async close() { await Promise.all([origin.close(), edge.close()]); },
  };
}
