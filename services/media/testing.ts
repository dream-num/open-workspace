import { randomBytes, randomUUID } from "node:crypto";
import type { MediaRtpCapabilities, MediaRtpCodec, MediaRtpParameters } from "@open-workspace/core/media-service";
import { EngineRefusal, type EngineProducer, type MediaEngine } from "./engine.ts";

/*
 * An engine that forwards nothing, for the registry's and the server's tests: it makes objects with ids, remembers
 * which are open, and answers `canConsume` by the codec names, as a router would by its capabilities.
 */

const mimes = (codecs: MediaRtpCodec[] | undefined) => (codecs ?? []).map((codec) => String(codec.mimeType).toLowerCase());
export const testCodecs: MediaRtpCodec[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90000 },
  { kind: "video", mimeType: "video/H264", clockRate: 90000 },
];

export function fakeEngine(workers = 1) {
  const open = new Set<string>();
  const lost = new Map<string, (reason: string) => void>();
  const transports = new Map<string, (reason: string) => void>();
  const sent = new Map<string, MediaRtpParameters>();
  const exits = new Map<string, { producer: string; resumed: boolean }>();
  const entries = new Map<string, { producer: string; source: { ip: string; port: number } }>();
  let entryPort = 45_000;
  let slow: Promise<void> | undefined;
  const make = (kind: string) => { const id = `${kind}-${randomUUID()}`; open.add(id); return id; };
  const engine: MediaEngine = {
    name: "fake", version: "0", workers,
    async createRoom(_worker, tell) {
      await slow;
      const room = make("router");
      lost.set(room, tell);
      return {
        rtpCapabilities: { codecs: testCodecs },
        async createTransport(closed) {
          const id = make("transport");
          transports.set(id, closed);
          let connected = false;
          return {
            id, iceParameters: { usernameFragment: id }, iceCandidates: [], dtlsParameters: { role: "auto" },
            async connect(dtlsParameters) {
              if (!Array.isArray(dtlsParameters.fingerprints)) throw new EngineRefusal("dtlsParameters need fingerprints.");
              if (connected) throw new Error("connect() already called");
              connected = true;
            },
            restartIce: async () => ({ usernameFragment: randomUUID() }),
            async produce({ kind, rtpParameters }) {
              const supported = mimes(rtpParameters.codecs).filter((mime) => mimes(testCodecs).includes(mime));
              if (!supported.length) throw new EngineRefusal("The router has none of these codecs.");
              const producer = make("producer");
              sent.set(producer, rtpParameters);
              return { id: producer, kind, async pause() {}, async resume() {}, close: () => void open.delete(producer) };
            },
            async consume({ producer }) {
              const consumer = make("consumer");
              return { id: consumer, kind: producer.kind, rtpParameters: sent.get(producer.id) ?? {}, async resume() {}, close: () => void open.delete(consumer) };
            },
            close: () => void open.delete(id),
          };
        },
        async createExit({ producer, srtp }) {
          const exit = make("exit");
          exits.set(exit, { producer: producer.id, resumed: false });
          return { id: exit, kind: producer.kind, rtpParameters: sent.get(producer.id) ?? {},
            ...(srtp && { sendSrtp: { cryptoSuite: srtp.cryptoSuite, keyBase64: randomBytes(30).toString("base64") } }), async resume() { exits.get(exit)!.resumed = true; }, close: () => { open.delete(exit); exits.delete(exit); } };
        },
        async createEntry({ source, kind, rtpParameters, srtp }) {
          const supported = mimes(rtpParameters.codecs).filter((mime) => mimes(testCodecs).includes(mime));
          if (!supported.length) throw new EngineRefusal("The router has none of these codecs.");
          const entry = make("entry"), producer = make("producer");
          sent.set(producer, rtpParameters);
          entries.set(entry, { producer, source });
          return {
            id: entry,
            producer: { id: producer, kind, async pause() {}, async resume() {}, close: () => void open.delete(producer) },
            target: { ip: "127.0.0.1", port: entryPort++ },
            ...(srtp && { sendSrtp: { cryptoSuite: srtp.cryptoSuite, keyBase64: randomBytes(30).toString("base64") } }),
            close: () => { open.delete(entry); open.delete(producer); entries.delete(entry); },
          };
        },
        canConsume: (producer: EngineProducer, capabilities: MediaRtpCapabilities) =>
          mimes(sent.get(producer.id)?.codecs).some((mime) => mimes(capabilities.codecs).includes(mime)),
        close: () => void open.delete(room),
      };
    },
    async close() { open.clear(); },
  };
  return {
    engine,
    /** The exits the engine holds, with whether each sends. */
    exits: () => new Map(exits),
    /** The entries the engine holds. */
    entries: () => new Map(entries),
    /** The ids of what the engine still holds open. */
    open: () => [...open],
    /** Makes the next rooms wait until the answer's function is called. */
    hold() { let release!: () => void; slow = new Promise<void>((resolve) => { release = resolve; }); return () => { slow = undefined; release(); }; },
    /** A worker dies: every room is lost. */
    crash(reason = "worker_died") { for (const tell of [...lost.values()]) tell(reason); lost.clear(); },
    /** A peer ends its DTLS. */
    hangUp(transport: string) { transports.get(transport)?.("dtls_closed"); },
  };
}
