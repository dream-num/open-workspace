import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import { EngineRefusal, type EngineConsumer, type EngineEntry, type EngineExit, type EngineProducer, type EngineRoom, type EngineTransport, type MediaEngine } from "./engine.ts";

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

export async function createMediasoupEngine(options: MediasoupOptions): Promise<MediaEngine> {
  const pool: { worker: types.Worker; server?: types.WebRtcServer; lost: Set<(reason: string) => void> }[] = [];
  const listen = (port?: number): types.TransportListenInfo[] => (["udp", "tcp"] as const).map((protocol) => ({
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

  const producerOf = (made: types.Producer): EngineProducer => ({
    id: made.id, kind: made.kind,
    pause: () => made.pause(), resume: () => made.resume(), close: () => made.close(),
  });
  const consumerOf = (made: types.Consumer): EngineConsumer => ({
    id: made.id, kind: made.kind, rtpParameters: made.rtpParameters as EngineConsumer["rtpParameters"],
    resume: () => made.resume(), close: () => made.close(),
  });
  function transportOf(made: types.WebRtcTransport, mirror?: (id: string) => Promise<() => void>): EngineTransport {
    return {
      id: made.id,
      iceParameters: made.iceParameters as unknown as EngineTransport["iceParameters"],
      iceCandidates: made.iceCandidates as unknown as EngineTransport["iceCandidates"],
      dtlsParameters: made.dtlsParameters as unknown as EngineTransport["dtlsParameters"],
      connect: (dtlsParameters) => asked(() => made.connect({ dtlsParameters: dtlsParameters as unknown as types.DtlsParameters })),
      restartIce: async () => await made.restartIce() as unknown as EngineTransport["iceParameters"],
      produce: async ({ kind, rtpParameters, paused }) => producerOf(await asked(() => made.produce({ kind, rtpParameters: rtpParameters as unknown as types.RtpParameters, paused }))),
      async consume({ producer, rtpCapabilities }) {
        const release = await mirror?.(producer.id);
        try {
          const consumer = await asked(() => made.consume({ producerId: producer.id, rtpCapabilities: rtpCapabilities as unknown as types.RtpCapabilities, paused: true }));
          if (release) consumer.observer.once("close", release);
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
      async function mirror(id: string, destination: types.Router) {
        let sources = mirrors.get(destination);
        if (!sources) { sources = new Map(); mirrors.set(destination, sources); }
        let shared = sources.get(id);
        if (!shared) {
          const releaseCapacity = reservePipe(index);
          const forget = () => { releaseCapacity(); sources.delete(id); };
          // The SDK mirrors pause, resume and close. Only a loopback PipeTransport receives these packets.
          const pipe = router.pipeToRouter({ producerId: id, router: destination, keepId: true, listenInfo: { protocol: "udp", ip: "127.0.0.1" }, enableSctp: false })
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
        return () => { if (--shared.subscribers === 0) pipe.close(); };
      }
      const room: EngineRoom = {
        multipleWorkers: pool.length > 1,
        rtpCapabilities: router.rtpCapabilities as unknown as EngineRoom["rtpCapabilities"],
        async createTransport(onClose, worker = index) {
          const destination = await receiverRouter(worker), server = pool[worker].server;
          const made = await destination.createWebRtcTransport(server
            ? { webRtcServer: server, enableUdp: true, enableTcp: true, preferUdp: true }
            : { listenInfos: listen(), enableUdp: true, enableTcp: true, preferUdp: true });
          made.on("dtlsstatechange", state => { if (state === "closed" || state === "failed") onClose("dtls_" + state); });
          return transportOf(made, worker === index ? undefined : id => mirror(id, destination));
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
