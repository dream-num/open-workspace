import { randomUUID } from "node:crypto";
import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import type { MediaConfig } from "./config.ts";

/*
 * The rooms of calls and the media objects in them (RTC-015, RTC-019, RTC-024, RTC-032). One running call is one room,
 * one mediasoup Router on one worker, under the media epoch the workspace gave it. Every transport, producer and
 * consumer is registered under its call, its endpoint and the epoch, and is reached and closed only through this
 * registry: a command names the endpoint it acts for, and an object of another endpoint, another call or another epoch
 * is not there for it. An endpoint whose lease the workspace stops renewing loses its media when the lease ends
 * (RTC-025). What made something is remembered by its operation id, so that a command sent again, or looked up after
 * its answer was lost, answers what it did (RTC-020).
 */

export class Refusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The codecs a room speaks: Opus for audio, VP8 and H.264 for video, so that Chrome, Firefox and Safari meet (RTC-031). */
export const mediaCodecs: types.RouterRtpCodecCapability[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48_000, channels: 2 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90_000, parameters: { "x-google-start-bitrate": 1000 } },
  {
    kind: "video", mimeType: "video/H264", clockRate: 90_000,
    parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 },
  },
];

interface Owned { call: string; endpoint: string; epoch: number }
interface Endpoint {
  id: string;
  transports: Map<string, types.WebRtcTransport>;
  producers: Map<string, types.Producer>;
  consumers: Map<string, types.Consumer>;
  leaseUntil: number;
}
interface Room {
  id: string;
  call: string;
  epoch: number;
  router: types.Router;
  worker: Worker;
  endpoints: Map<string, Endpoint>;
}
interface Worker { worker: types.Worker; server?: types.WebRtcServer; rooms: number }

/** How long an endpoint's media lives before the workspace first renews its lease. */
const FIRST_LEASE_MS = 15_000;
/** Answers kept for operations that made something. */
const REMEMBERED = 5_000;

export interface Command { method: string; operationId?: string; call: string; epoch: number; endpoint?: string; payload: Record<string, unknown> }

export class Rooms {
  readonly node = randomUUID();
  readonly version = mediasoup.version;
  #config: MediaConfig;
  #workers: Worker[] = [];
  #rooms = new Map<string, Room>();
  #owners = new Map<string, Owned>();
  #operations = new Map<string, unknown>();
  #timer: NodeJS.Timeout | undefined;
  #log: (message: string) => void;

  constructor(config: MediaConfig, log: (message: string) => void = () => {}) {
    this.#config = config;
    this.#log = log;
  }

  async start() {
    for (let index = 0; index < this.#config.workers; index++) this.#workers.push(await this.#worker(index));
    this.#timer = setInterval(() => this.#expire(), 1_000);
    this.#timer.unref();
  }

  async #worker(index: number): Promise<Worker> {
    const { ports, webRtcServer, listenIp, announcedAddress, logLevel } = this.#config;
    const worker = await mediasoup.createWorker({ logLevel, ...(webRtcServer ? {} : { rtcMinPort: ports.min, rtcMaxPort: ports.max }) });
    const entry: Worker = { worker, rooms: 0 };
    if (webRtcServer) {
      // One UDP and one TCP port per worker, counted from the first one given.
      const port = ports.min + index;
      entry.server = await worker.createWebRtcServer({
        listenInfos: [
          { protocol: "udp", ip: listenIp, port, ...(announcedAddress ? { announcedAddress } : {}) },
          { protocol: "tcp", ip: listenIp, port, ...(announcedAddress ? { announcedAddress } : {}) },
        ],
      });
    }
    // A worker that dies takes its rooms with it: they are forgotten, and the workspace places them again under a new
    // epoch when it next asks (RTC-020). A new worker takes its place.
    worker.on("died", (error) => {
      this.#log(`A media worker died: ${error.message}`);
      for (const room of [...this.#rooms.values()]) if (room.worker === entry) this.#forget(room);
      const at = this.#workers.indexOf(entry);
      void this.#worker(at).then((fresh) => { this.#workers[at] = fresh; }, (failed: Error) => this.#log(`A media worker could not be started again: ${failed.message}`));
    });
    return entry;
  }

  health() {
    const { webRtcServer, ports, announcedAddress } = this.#config;
    return {
      node: this.node, version: this.version, workers: this.#workers.length, rooms: this.#rooms.size,
      ...(announcedAddress ? { announcedAddress } : {}),
      listen: webRtcServer
        ? { webRtcServer: true, udp: this.#workers.map((_, index) => ports.min + index), tcp: this.#workers.map((_, index) => ports.min + index) }
        : { webRtcServer: false, ports: `${ports.min}-${ports.max}` },
    };
  }

  async execute(command: Command): Promise<unknown> {
    if (command.method === "operation.get") {
      const key = command.operationId ?? "";
      return this.#operations.has(key) ? { state: "done", result: this.#operations.get(key) } : { state: "unknown" };
    }
    if (command.operationId && this.#operations.has(command.operationId)) return this.#operations.get(command.operationId);
    let result: unknown;
    try {
      result = await this.#run(command);
    } catch (error) {
      // An object mediasoup closed on its own, as a consumer whose producer went, is gone: said as not found.
      const name = (error as { name?: string }).name;
      if (name === "NotFoundError" || name === "InvalidStateError") throw new Refusal("not_found", (error as Error).message);
      throw error;
    }
    if (command.operationId) {
      this.#operations.set(command.operationId, result);
      if (this.#operations.size > REMEMBERED) this.#operations.delete(this.#operations.keys().next().value!);
    }
    return result;
  }

  async #run(command: Command): Promise<unknown> {
    const { method, call, epoch, payload } = command;
    if (method === "room.ensure") return this.#ensure(call, epoch);
    const room = this.#rooms.get(call);
    if (!room) throw new Refusal("not_found", "This media service has no room for that call.");
    // An old epoch acts on nothing of the new one; a newer epoch than the room's means the room is stale (RTC-019).
    if (room.epoch !== epoch) throw new Refusal("stale_epoch", `The room is at epoch ${room.epoch}.`);
    switch (method) {
      case "room.close":
        this.#forget(room);
        return { closed: true };
      case "room.inspect":
        return { room: room.id, epoch: room.epoch, endpoints: [...room.endpoints.values()].map((entry) => ({ id: entry.id, transports: entry.transports.size, producers: entry.producers.size, consumers: entry.consumers.size, leaseUntil: entry.leaseUntil })) };
      case "endpoint.renew": {
        const until = Number(payload.until);
        const listed = new Set(payload.endpoints as string[]);
        for (const endpoint of room.endpoints.values()) if (listed.has(endpoint.id)) endpoint.leaseUntil = until;
        return { renewed: listed.size };
      }
      case "endpoint.close": {
        const endpoint = room.endpoints.get(this.#endpointId(command));
        if (endpoint) this.#close(room, endpoint);
        return { closed: true };
      }
    }
    const endpoint = this.#endpoint(room, this.#endpointId(command));
    switch (method) {
      case "transport.create": {
        const direction = payload.direction === "send" ? "send" : "recv";
        const owner = this.#workers.find((entry) => entry === room.worker)!;
        const { listenIp, announcedAddress } = this.#config;
        const transport = await room.router.createWebRtcTransport({
          ...(owner.server ? { webRtcServer: owner.server } : {
            listenInfos: [
              { protocol: "udp", ip: listenIp, ...(announcedAddress ? { announcedAddress } : {}) },
              { protocol: "tcp", ip: listenIp, ...(announcedAddress ? { announcedAddress } : {}) },
            ],
          }),
          enableUdp: true, enableTcp: true, preferUdp: true, initialAvailableOutgoingBitrate: 1_000_000, appData: { direction },
        });
        endpoint.transports.set(transport.id, transport);
        this.#own(transport.id, room, endpoint);
        transport.observer.on("close", () => { endpoint.transports.delete(transport.id); this.#owners.delete(transport.id); });
        return { id: transport.id, iceParameters: transport.iceParameters, iceCandidates: transport.iceCandidates, dtlsParameters: transport.dtlsParameters };
      }
      case "transport.connect":
        await this.#transport(room, endpoint, payload.transport).connect({ dtlsParameters: payload.dtlsParameters as types.DtlsParameters });
        return { connected: true };
      case "transport.restartIce":
        return { iceParameters: await this.#transport(room, endpoint, payload.transport).restartIce() };
      case "producer.create": {
        const transport = this.#transport(room, endpoint, payload.transport);
        if (transport.appData.direction !== "send") throw new Refusal("forbidden", "Media is sent on a send transport.");
        const producer = await transport.produce({ kind: payload.kind as types.MediaKind, rtpParameters: payload.rtpParameters as types.RtpParameters, appData: { source: payload.source } });
        endpoint.producers.set(producer.id, producer);
        this.#own(producer.id, room, endpoint);
        producer.observer.on("close", () => { endpoint.producers.delete(producer.id); this.#owners.delete(producer.id); });
        return { id: producer.id };
      }
      case "producer.pause":
        await this.#producer(room, endpoint, payload.producer).pause();
        return { paused: true };
      case "producer.resume":
        await this.#producer(room, endpoint, payload.producer).resume();
        return { paused: false };
      case "producer.close":
        this.#producer(room, endpoint, payload.producer).close();
        return { closed: true };
      case "consumer.create": {
        const transport = this.#transport(room, endpoint, payload.transport);
        if (transport.appData.direction !== "recv") throw new Refusal("forbidden", "Media is received on a recv transport.");
        // The producer must be of this room and this epoch, whoever's it is; its id from elsewhere finds nothing (RTC-024).
        const producerId = String(payload.producer);
        const owner = this.#owners.get(producerId);
        if (!owner || owner.call !== room.call || owner.epoch !== room.epoch) throw new Refusal("not_found", "There is no such producer in this room.");
        if (owner.endpoint === endpoint.id) throw new Refusal("invalid_input", "An endpoint does not receive its own producer.");
        const rtpCapabilities = payload.rtpCapabilities as types.RtpCapabilities;
        // mediasoup does not transcode: a device that cannot receive what is sent is told so, never sent it (RTC-031).
        if (!room.router.canConsume({ producerId, rtpCapabilities })) throw new Refusal("unsupported", "This device cannot receive that track's codec.");
        const consumer = await transport.consume({ producerId, rtpCapabilities, paused: true });
        endpoint.consumers.set(consumer.id, consumer);
        this.#own(consumer.id, room, endpoint);
        consumer.observer.on("close", () => { endpoint.consumers.delete(consumer.id); this.#owners.delete(consumer.id); });
        return { id: consumer.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters, producerId };
      }
      case "consumer.resume":
        // Resumed only when the client says it is ready to receive, so that the first frames are not lost (RTC-030).
        await this.#consumer(room, endpoint, payload.consumer).resume();
        return { paused: false };
      case "consumer.pause":
        await this.#consumer(room, endpoint, payload.consumer).pause();
        return { paused: true };
      case "consumer.close":
        this.#consumer(room, endpoint, payload.consumer).close();
        return { closed: true };
      default:
        throw new Refusal("unsupported", `${method} is not a method of this media service.`);
    }
  }

  async #ensure(call: string, epoch: number) {
    const existing = this.#rooms.get(call);
    if (existing && existing.epoch > epoch) throw new Refusal("stale_epoch", `The room is at epoch ${existing.epoch}.`);
    if (existing && existing.epoch === epoch) return { room: existing.id, node: this.node, epoch, rtpCapabilities: existing.router.rtpCapabilities };
    if (existing) this.#forget(existing);
    // A new room goes to the worker with the fewest (RTC-051).
    const worker = [...this.#workers].sort((left, right) => left.rooms - right.rooms)[0];
    if (!worker) throw new Refusal("unavailable", "This media service has no worker running.");
    const router = await worker.worker.createRouter({ mediaCodecs });
    const room: Room = { id: randomUUID(), call, epoch, router, worker, endpoints: new Map() };
    worker.rooms += 1;
    this.#rooms.set(call, room);
    return { room: room.id, node: this.node, epoch, rtpCapabilities: router.rtpCapabilities };
  }

  #endpointId(command: Command) {
    if (!command.endpoint) throw new Refusal("invalid_input", "The command names no endpoint.");
    return command.endpoint;
  }
  #endpoint(room: Room, id: string): Endpoint {
    let endpoint = room.endpoints.get(id);
    if (!endpoint) {
      endpoint = { id, transports: new Map(), producers: new Map(), consumers: new Map(), leaseUntil: Date.now() + FIRST_LEASE_MS };
      room.endpoints.set(id, endpoint);
    }
    return endpoint;
  }
  #own(id: string, room: Room, endpoint: Endpoint) { this.#owners.set(id, { call: room.call, endpoint: endpoint.id, epoch: room.epoch }); }
  /** An object of this endpoint, in this room and epoch; anything else is refused as not this endpoint's. */
  #check<T>(room: Room, endpoint: Endpoint, id: unknown, map: Map<string, T>, what: string): T {
    const key = String(id);
    const owner = this.#owners.get(key);
    if (!owner || owner.call !== room.call || owner.epoch !== room.epoch) throw new Refusal("not_found", `There is no such ${what} in this room.`);
    const found = map.get(key);
    if (owner.endpoint !== endpoint.id || !found) throw new Refusal("forbidden", `That ${what} is not this endpoint's.`);
    return found;
  }
  #transport(room: Room, endpoint: Endpoint, id: unknown) { return this.#check(room, endpoint, id, endpoint.transports, "transport"); }
  #producer(room: Room, endpoint: Endpoint, id: unknown) { return this.#check(room, endpoint, id, endpoint.producers, "producer"); }
  #consumer(room: Room, endpoint: Endpoint, id: unknown) { return this.#check(room, endpoint, id, endpoint.consumers, "consumer"); }

  /** Closes an endpoint's media: its transports, and with them its producers and consumers. */
  #close(room: Room, endpoint: Endpoint) {
    for (const transport of endpoint.transports.values()) transport.close();
    room.endpoints.delete(endpoint.id);
  }
  #forget(room: Room) {
    if (this.#rooms.get(room.call) === room) this.#rooms.delete(room.call);
    for (const endpoint of room.endpoints.values()) for (const id of [...endpoint.transports.keys(), ...endpoint.producers.keys(), ...endpoint.consumers.keys()]) this.#owners.delete(id);
    if (!room.router.closed) room.router.close();
    room.worker.rooms = Math.max(0, room.worker.rooms - 1);
  }
  /** Media whose lease ran out stops: the workspace stopped vouching for it (RTC-025). */
  #expire(now = Date.now()) {
    for (const room of this.#rooms.values()) {
      for (const endpoint of [...room.endpoints.values()]) {
        if (endpoint.leaseUntil < now) {
          this.#log(`The lease of endpoint ${endpoint.id} of call ${room.call} ran out: its media is closed.`);
          this.#close(room, endpoint);
        }
      }
    }
  }
  /** For the tests: runs the lease check as if at `now`. */
  expire(now: number) { this.#expire(now); }

  close() {
    clearInterval(this.#timer);
    for (const room of [...this.#rooms.values()]) this.#forget(room);
    for (const worker of this.#workers) worker.worker.close();
  }
}
