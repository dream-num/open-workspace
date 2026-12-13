import { randomUUID } from "node:crypto";
import { kindOfSource, trackSources, type TrackSource } from "@open-workspace/core/call";
import { CALL_AGENT_BOUNDS } from "@open-workspace/core/call-agent";
import {
  DEFAULT_EXIT_ADDRESSES, MEDIA_LEASE_LIMIT, MEDIA_RPC, exitAddressAllowed, loopbackAddress, mediaRpcMethods, mediaSrtpSuites,
  type MediaCascade, type MediaPipePeer, type MediaPipeTrack, type MediaEvent, type MediaRpc, type MediaRpcErrorBody, type MediaRpcErrorCode, type MediaRpcMethod, type MediaRtpCapabilities,
} from "@open-workspace/core/media-service";
import { EngineRefusal, type EnginePipe, type EngineConsumer, type EngineEntry, type EngineExit, type EngineProducer, type EngineRoom, type EngineTransport, type MediaEngine } from "./engine.ts";

/*
 * The service's registry (RTC-015, RTC-019, RTC-020, RTC-024): every room, and every transport, producer and consumer
 * in it, under the call, the endpoint and the epoch it was made for. Nothing is reached or closed except through it.
 *
 * - A request names its call and epoch. An older epoch than the room's is `stale_epoch`; a room that is not there, or
 *   a newer epoch than it holds, is `not_found`.
 * - A request that uses an object names its endpoint. A handle of another endpoint, another room or another kind is
 *   `not_found`, exactly as one that never existed, so a handle that leaked is worth nothing.
 * - A request that makes something runs once per `operationId`: sent again it answers the first answer, while the
 *   first is still running it waits for it, and `operation.get` says what became of it.
 * - Closing cascades here, not in whoever asked: a transport takes its producers and consumers, a producer its
 *   consumers, an endpoint all of its own, a room everything. Nothing is left without an owner when a request fails
 *   halfway, because an object enters the registry only once the engine made it, and leaves it before the engine
 *   closes it.
 * - A room made with a lease (R4; RTC-025) holds an endpoint's objects only while its lease runs: from its first
 *   transport, then as long as `lease.renew` names it. When it runs out, everything of the endpoint is closed and
 *   each of its transports reported closed with `lease_expired`, whether or not the workspace is there to say so:
 *   a revocation that never arrived, or a workspace that went away, stops the media within the lease.
 * - An agent's endpoint (AGH-104, AGH-302) is leased in every room, with or without a room's lease, and for three
 *   seconds at most whatever a renewal asks: once `lease.renew` named it under `agents`, no renewal makes it longer.
 *   A stop that reached nobody still ends the agent's media within that lease and the check after it.
 * - An exit (R5; RTC-038) sends one producer to a recorder. It belongs to the recorder session named as its
 *   endpoint, is leased as an endpoint is, closes with its producer, and goes only to an address the deployment
 *   allows (`exitAddresses`): a request naming any other is `forbidden`, and one that leaves the host without SRTP too.
 */

type Subject = NonNullable<MediaRpcErrorBody["error"]["subject"]>;
export class MediaRpcError extends Error {
  readonly code: MediaRpcErrorCode;
  readonly subject?: Subject;
  constructor(code: MediaRpcErrorCode, message: string, subject?: Subject) { super(message); this.code = code; if (subject) this.subject = subject; }
  toBody(): MediaRpcErrorBody["error"] { return { code: this.code, message: this.message, ...(this.subject ? { subject: this.subject } : {}) }; }
}
const invalid = (message: string) => new MediaRpcError("invalid_request", message);
const missing = (what: Subject) => new MediaRpcError("not_found", `There is no such ${what}.`, what);
/** Refusals that would be the same if asked again: kept with the operation. The others may pass, so they are not. */
const lasting: readonly MediaRpcErrorCode[] = ["invalid_request", "not_found", "stale_epoch", "conflict", "out_of_order", "unsupported_codec"];

type Entry = (
  | { kind: "transport"; handle: string; endpointId: string; direction: "send" | "recv"; connected: boolean; engine: EngineTransport }
  | { kind: "producer"; handle: string; endpointId: string; transport: string; source: TrackSource; engine: EngineProducer; forwarding?: Promise<MediaPipeTrack> }
  | { kind: "consumer"; handle: string; endpointId: string; transport: string; producer: string; engine: EngineConsumer }
  | { kind: "exit"; handle: string; endpointId: string; producer: string; engine: EngineExit }
  | { kind: "entry"; handle: string; endpointId: string; producer: string; engine: EngineEntry }) & { worker?: number; release?(): void };
interface Room {
  pipe?: Promise<EnginePipe>;
  relayUntil?: number;
  retired?: Set<string>;
  link?: { peer: MediaPipePeer; ready: Promise<void> };
  imports?: Map<string, { endpointId: string; transport: string; ready: Promise<void> }>;
  callId: string; workspace: string; epoch: number; handle: string; worker: number; engine: EngineRoom; objects: Map<string, Entry>;
  byEndpoint: Map<string, Set<Entry>>;
  receivers: number;
  /** How long an endpoint's media goes on without a renewal, where the room was made with a lease. */
  leaseMs?: number;
  /** By endpoint: until when its media may go on. */
  leases: Map<string, number>;
  /** The endpoints the workspace said are agents': their lease is never longer than the agent's bound. */
  agents: Set<string>;
}
interface Operation { method: MediaRpcMethod; fingerprint: string; state: "running" | "done" | "failed"; at: number; running?: Promise<unknown>; response?: unknown; error?: MediaRpcErrorBody["error"] }

export interface MediaServiceOptions {
  engine: MediaEngine;
  /** The node's name, stable across its restarts. */
  nodeId: string;
  cascade?: MediaCascade & { peers: readonly string[] };
  /**
   * The most consumers one worker carries before the service takes no new room on it and no new consumer in its
   * rooms: mediasoup's documentation puts a worker, one CPU core, at roughly 500 (RTC-032, section 9.1).
   */
  consumersPerWorker?: number;
  /** A small meeting stays on its original router. Wider audiences use the other workers on this node. */
  singleRouterReceivers?: number;
  now?: () => number;
  /** How often leases are looked at, in milliseconds; 0 for a test that calls `expire` itself. */
  leaseCheckMs?: number;
  /**
   * Where exits may send tracks (R5; RTC-038): addresses and IPv4 networks. Default: the host itself, where a recorder
   * beside the service listens. An empty list makes no exits.
   */
  exitAddresses?: readonly string[];
  /**
   * Where entries may accept an agent's voice from (MA3; AGH-120): addresses and IPv4 networks. Defaults to
   * `exitAddresses` when unset. An empty list makes no entries.
   */
  entryAddresses?: readonly string[];
}

const KEPT_OPERATIONS = 4096, KEPT_EVENTS = 2048, OPERATION_MS = 10 * 60_000;

export function createMediaService({ engine, nodeId, cascade, consumersPerWorker = 500, singleRouterReceivers = 16, now = Date.now, leaseCheckMs = 1000, exitAddresses = DEFAULT_EXIT_ADDRESSES, entryAddresses = exitAddresses }: MediaServiceOptions) {
  const bootId = randomUUID();
  const rooms = new Map<string, Room>();
  const usage = Array.from({ length: engine.workers }, () => ({ consumers: 0, receivers: 0 }));
  function reserve(worker: number) {
    const load = usage[worker];
    if (load.consumers >= consumersPerWorker) throw new MediaRpcError("capacity", "This room's media worker is full.");
    load.consumers++;
    let held = true;
    return () => { if (held) { held = false; load.consumers--; } };
  }
  function leastLoaded(receiving: boolean) {
    let best: number | undefined, bestLoad = Infinity;
    for (const [worker, load] of usage.entries()) {
      if (engine.available?.(worker, receiving) === false || load.consumers >= consumersPerWorker) continue;
      const score = load.consumers + (receiving ? load.receivers : 0);
      if (score < bestLoad) { best = worker; bestLoad = score; }
    }
    if (best === undefined) throw new MediaRpcError("capacity", "No available media worker has space.");
    return best;
  }
  function receivingWorker(room: Room) {
    if (!room.engine.multipleWorkers || (room.receivers < singleRouterReceivers && usage[room.worker].consumers < consumersPerWorker)) return room.worker;
    return leastLoaded(true);
  }
  const operations = new Map<string, Operation>();
  const events: MediaEvent[] = [];
  const waiting = new Set<() => void>();
  let sequence = 0;
  let closed = false;

  const text = (value: unknown, name: string, max = 256) => {
    if (typeof value !== "string" || !value || value.length > max) throw invalid(`${name} is a text of 1 to ${max} characters.`);
    return value;
  };
  const whole = (value: unknown, name: string) => {
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid(`${name} is a whole number, 0 or more.`);
    return value as number;
  };
  const record = (value: unknown, name: string) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(`${name} is an object.`);
    return value as Record<string, unknown>;
  };

  function report(event: Record<string, unknown> & { type: MediaEvent["type"] }) {
    events.push({ sequence: ++sequence, at: now(), ...event } as MediaEvent);
    if (events.length > KEPT_EVENTS) events.shift();
    for (const wake of [...waiting]) wake();
  }

  /** An endpoint's lease from its first object: the room's, or an agent's bound for an endpoint named an agent's. */
  function startLease(room: Room, endpointId: string) {
    const ms = room.agents.has(endpointId) ? CALL_AGENT_BOUNDS.agentMediaLeaseSeconds * 1000 : room.leaseMs;
    if (ms && !room.leases.has(endpointId)) room.leases.set(endpointId, now() + ms);
  }

  // Duplicate checks and lease expiry only need one device, even when the room has thousands of receivers.
  function register(room: Room, entry: Entry) {
    room.objects.set(entry.handle, entry);
    let entries = room.byEndpoint.get(entry.endpointId);
    if (!entries) room.byEndpoint.set(entry.endpointId, entries = new Set());
    entries.add(entry);
  }
  const owned = (room: Room, endpointId: string) => [...(room.byEndpoint.get(endpointId) ?? [])];

  /** Takes an object and what hangs on it out of the registry, then closes it in the engine. Answers how many. */
  function drop(room: Room, entry: Entry): number {
    if (!room.objects.delete(entry.handle)) return 0;
    const entries = room.byEndpoint.get(entry.endpointId)!;
    entries.delete(entry);
    if (!entries.size) room.byEndpoint.delete(entry.endpointId);
    entry.release?.();
    let count = 1;
    // Only producers have dependents on other devices. Consumers and exits are leaves.
    const candidates = entry.kind === "producer" ? room.objects.values()
      : entry.kind === "transport" || entry.kind === "entry" ? entries : [];
    for (const other of candidates) {
      const hangs = entry.kind === "transport" ? (other.kind === "producer" || other.kind === "consumer") && other.transport === entry.handle
        : entry.kind === "entry" ? other.kind === "producer" && other.transport === entry.handle
        : entry.kind === "producer" && (other.kind === "consumer" || other.kind === "exit") && other.producer === entry.handle;
      if (hangs) count += drop(room, other);
    }
    try { entry.engine.close(); } catch { /* It is out of the registry either way; the engine closes with its room at the latest. */ }
    return count;
  }
  function dropRoom(room: Room) {
    if (rooms.get(room.callId) === room) rooms.delete(room.callId);
    for (const entry of [...room.objects.values()]) drop(room, entry);
    try { room.engine.close(); } catch { /* Gone with its worker. */ }
  }

  function roomOf(request: Record<string, unknown>) {
    const callId = text(request.callId, "callId"), epoch = whole(request.epoch, "epoch");
    const room = rooms.get(callId);
    if (!room || epoch > room.epoch) throw missing("room");
    if (epoch < room.epoch) throw new MediaRpcError("stale_epoch", "This room was placed again under a newer epoch.");
    return room;
  }
  function cascadeRoom(request: Record<string, unknown>, role?: MediaCascade["role"]) {
    if (!cascade || (role && role !== cascade.role)) throw new MediaRpcError("forbidden", "Relay role is not configured.");
    const room = roomOf(request);
    if (!room.leaseMs || (role && !room.link)) throw invalid("A relay needs a leased room and a connected peer.");
    return room;
  }
  function cancelImports(room: Room, endpoint: string, transport?: string, producer?: string) {
    // A close can overtake the export response, before any import job exists. Handles live for one epoch.
    if (cascade?.role === "edge" && (transport || producer)) {
      (room.retired ??= new Set()).add(JSON.stringify([endpoint, transport ?? producer]));
    }
    if (!room.imports) return;
    for (const [handle, job] of room.imports) {
      if (job.endpointId === endpoint && (!transport || transport === job.transport) && (!producer || producer === handle)) room.imports.delete(handle);
    }
  }
  function own<Kind extends Entry["kind"]>(room: Room, request: Record<string, unknown>, field: string, kind: Kind) {
    const endpointId = text(request.endpointId, "endpointId"), handle = text(request[field], field);
    const entry = room.objects.get(handle);
    if (!entry || entry.kind !== kind || entry.endpointId !== endpointId) throw missing(kind);
    return entry as Extract<Entry, { kind: Kind }>;
  }
  const ofEngine = async <T>(work: () => Promise<T>) => {
    try { return await work(); } catch (error) {
      if (error instanceof MediaRpcError) throw error;
      if (error instanceof EngineRefusal) throw invalid(error.message);
      throw new MediaRpcError("unavailable", "The media engine could not do this.");
    }
  };

  /** Runs `work` once for an operation id, and answers every repetition with what the first made of it. */
  function once<T>(operationId: string, method: MediaRpcMethod, fingerprint: string, work: () => Promise<T>): Promise<T> {
    const known = operations.get(operationId);
    if (known) {
      if (known.method !== method || known.fingerprint !== fingerprint) return Promise.reject(new MediaRpcError("conflict", "This operation id belongs to another request."));
      if (known.state === "running") return known.running as Promise<T>;
      if (known.state === "done") return Promise.resolve(known.response as T);
      return Promise.reject(new MediaRpcError(known.error!.code, known.error!.message, known.error!.subject));
    }
    const operation: Operation = { method, fingerprint, state: "running", at: now() };
    operation.running = work().then((response) => {
      operation.state = "done"; operation.response = response; delete operation.running;
      return response;
    }, (error: unknown) => {
      const code = error instanceof MediaRpcError ? error.code : "unavailable";
      if (lasting.includes(code)) { operation.state = "failed"; operation.error = (error as MediaRpcError).toBody(); delete operation.running; }
      else if (operations.get(operationId) === operation) operations.delete(operationId);
      throw error;
    });
    operations.set(operationId, operation);
    for (const [id, old] of operations) {
      if (operations.size <= KEPT_OPERATIONS && now() - old.at < OPERATION_MS) break;
      if (old.state !== "running") operations.delete(id);
    }
    return operation.running as Promise<T>;
  }

  const handlers: { [Method in MediaRpcMethod]: (request: Record<string, unknown>) => Promise<MediaRpc[Method]["response"]> } = {
    async "pipe.offer"(request) {
      const room = cascadeRoom(request);
      const create = room.engine.createPipe;
      if (!create) throw new MediaRpcError("unavailable", "No encrypted media relay is installed.");
      room.pipe ??= ofEngine(() => create.call(room.engine)).catch(error => { room.pipe = undefined; throw error; });
      return (await room.pipe).offer;
    },
    async "pipe.connect"(request) {
      const room = cascadeRoom(request);
      const peer = record(request.peer, "peer") as unknown as MediaPipePeer;
      if (typeof peer.ip !== "string" || !exitAddressAllowed(peer.ip, cascade!.peers) ||
        !Number.isInteger(peer.port) || peer.port < 1024 || peer.port > 65535 || peer.srtp?.cryptoSuite !== "AEAD_AES_256_GCM") {
        throw new MediaRpcError("forbidden", "The relay peer is outside this deployment.");
      }
      if (!room.pipe) throw invalid("Request an offer before connecting the relay.");
      if (room.link && (room.link.peer.ip !== peer.ip || room.link.peer.port !== peer.port ||
        room.link.peer.srtp.keyBase64 !== peer.srtp.keyBase64)) throw new MediaRpcError("conflict", "This epoch already has another peer.");
      const pipe = room.pipe;
      room.link ??= { peer, ready: ofEngine(async () => (await pipe).connect(peer)).catch(error => { room.link = undefined; throw error; }) };
      await room.link.ready;
      return { connected: true };
    },
    async "pipe.export"(request) {
      const room = cascadeRoom(request, "origin");
      const handle = text(request.producerHandle, "producerHandle");
      const producer = room.objects.get(handle);
      if (producer?.kind !== "producer") throw missing("producer");
      // Concurrent subscribers share the same upstream encoder and capacity reservation.
      if (!producer.forwarding) {
        const release = reserve(room.worker);
        producer.forwarding = ofEngine(async () => {
          await room.link!.ready;
          const consumer = await (await room.pipe!).export(handle);
          if (room.objects.get(handle) !== producer || rooms.get(room.callId) !== room) {
            consumer.close();
            throw missing("producer");
          }
          producer.release = () => { release(); consumer.close(); };
          return { endpointId: producer.endpointId, producerHandle: handle, transportHandle: producer.transport,
            source: producer.source, kind: producer.engine.kind, rtpParameters: consumer.rtpParameters };
        }).catch(error => { release(); producer.forwarding = undefined; throw error; });
      }
      return producer.forwarding;
    },
    async "pipe.import"(request) {
      const room = cascadeRoom(request, "edge");
      const track = record(request.track, "track") as unknown as MediaPipeTrack;
      const handle = text(track.producerHandle, "producerHandle"), endpointId = text(track.endpointId, "endpointId");
      const transport = text(track.transportHandle, "transportHandle");
      if (room.retired?.has(JSON.stringify([endpointId, transport])) || room.retired?.has(JSON.stringify([endpointId, handle]))) {
        throw missing("producer");
      }
      if (!trackSources.includes(track.source) || kindOfSource(track.source) !== track.kind) throw invalid("Invalid relay source.");
      const existing = room.objects.get(handle);
      if (existing && (existing.kind !== "producer" || existing.endpointId !== endpointId || existing.transport !== transport || existing.source !== track.source)) {
        throw new MediaRpcError("conflict", "Another source owns this handle.");
      }
      if (!existing) {
        const pending = room.imports ??= new Map();
        let job = pending.get(handle);
        if (!job) {
          const ready = ofEngine(async () => {
            await room.link!.ready;
            const engine = await (await room.pipe!).import(track);
            if (rooms.get(room.callId) !== room || pending.get(handle) !== job) { engine.close(); throw missing("producer"); }
            register(room, { kind: "producer", handle, endpointId, transport, source: track.source, engine });
            startLease(room, endpointId);
          }).finally(() => { if (pending.get(handle) === job) pending.delete(handle); });
          job = { ready, endpointId, transport };
          pending.set(handle, job);
        }
        await job.ready;
      }
      return { ready: true };
    },
    async "pipe.detach"(request) {
      const room = cascadeRoom(request, "edge");
      const endpoint = text(request.endpointId, "endpointId"), transport = text(request.transportHandle, "transportHandle");
      cancelImports(room, endpoint, transport);
      let closed = 0;
      for (const entry of owned(room, endpoint)) {
        if (entry.kind === "producer" && entry.transport === transport) closed += drop(room, entry);
      }
      return { closed };
    },
    async "node.describe"() {
      const consumers = usage.reduce((sum, load) => sum + load.consumers, 0);
      return { protocol: MEDIA_RPC.version, nodeId, bootId, ...(cascade && { cascade: { role: cascade.role, group: cascade.group } }), engine: { name: engine.name, version: engine.version }, rooms: rooms.size, consumers,
        capacity: { workers: engine.workers, consumersPerWorker }, leases: true, ...(engine.network ? { network: engine.network } : {}),
        ...(exitAddresses.length ? { exits: { addresses: [...exitAddresses] } } : {}),
        ...(entryAddresses.length ? { entries: { addresses: [...entryAddresses] } } : {}) };
    },
    "room.create"(request) {
      const callId = text(request.callId, "callId"), epoch = whole(request.epoch, "epoch"), workspace = text(request.workspace, "workspace");
      const leaseSeconds = request.leaseSeconds === undefined ? undefined : whole(request.leaseSeconds, "leaseSeconds");
      if (leaseSeconds !== undefined && (leaseSeconds < 1 || leaseSeconds > MEDIA_LEASE_LIMIT)) throw invalid(`leaseSeconds is from 1 to ${MEDIA_LEASE_LIMIT}.`);
      return once(text(request.operationId, "operationId"), "room.create", JSON.stringify([callId, epoch, workspace]), async () => {
        const current = rooms.get(callId);
        if (current && epoch < current.epoch) throw new MediaRpcError("stale_epoch", "This call's room is at a newer epoch.");
        const answer = (room: Room) => ({ roomHandle: room.handle, nodeId, bootId, epoch: room.epoch, routerRtpCapabilities: room.engine.rtpCapabilities });
        if (current && epoch === current.epoch) {
          if (current.workspace !== workspace) throw missing("room");
          return answer(current);
        }
        // The least loaded worker takes the room, unless every worker is as full as one may get.
        const worker = leastLoaded(false);
        const room: Room = { callId, workspace, epoch, handle: randomUUID(), worker, receivers: 0, objects: new Map(), byEndpoint: new Map(), engine: undefined as unknown as EngineRoom,
          leases: new Map(), agents: new Set(), ...(leaseSeconds ? { leaseMs: leaseSeconds * 1000 } : {}) };
        room.engine = await ofEngine(() => engine.createRoom(worker, (reason) => {
          if (rooms.get(callId) !== room) return;
          dropRoom(room);
          report({ type: "room.lost", workspace, callId, epoch, reason });
        }, reserve));
        // Another request may have placed the call while the engine worked: the newer epoch stays, and equal ones are one room.
        const raced = rooms.get(callId);
        if (raced && raced !== current && raced.epoch >= epoch) {
          try { room.engine.close(); } catch { /* Never entered the registry. */ }
          if (raced.epoch > epoch) throw new MediaRpcError("stale_epoch", "This call's room is at a newer epoch.");
          return answer(raced);
        }
        if (raced) dropRoom(raced);
        // Also cover a half-created pair whose owner disappeared before the first pipe offer.
        if (cascade && room.leaseMs) room.relayUntil = now() + MEDIA_LEASE_LIMIT * 1000;
        rooms.set(callId, room);
        return answer(room);
      });
    },
    "room.close"(request) {
      const callId = text(request.callId, "callId"), epoch = whole(request.epoch, "epoch");
      return once(text(request.operationId, "operationId"), "room.close", JSON.stringify([callId, epoch]), async () => {
        const room = rooms.get(callId);
        if (!room || room.epoch < epoch) return { closed: false };
        if (room.epoch > epoch) throw new MediaRpcError("stale_epoch", "This call's room is at a newer epoch.");
        dropRoom(room);
        return { closed: true };
      });
    },
    async "operation.get"(request) {
      const operation = operations.get(text(request.operationId, "operationId"));
      if (!operation) return { state: "unknown" };
      // One that is still running is answered when it ends: the caller asks because its own wait ran out.
      if (operation.state === "running") await operation.running!.catch(() => undefined);
      if (operation.state === "done") return { state: "done", method: operation.method, response: operation.response };
      if (operation.state === "failed") return { state: "failed", method: operation.method, error: operation.error! };
      return { state: "unknown" };
    },
    "transport.create"(request) {
      const direction = request.direction;
      if (cascade?.role === "edge" && direction === "send") throw new MediaRpcError("forbidden", "This SFU accepts receivers only.");
      if (direction !== "send" && direction !== "recv") throw invalid("direction is send or recv.");
      const endpointId = text(request.endpointId, "endpointId");
      return once(text(request.operationId, "operationId"), "transport.create", JSON.stringify([request.callId, request.epoch, endpointId, direction]), async () => {
        const room = roomOf(request);
        const taken = () => owned(room, endpointId).some((entry) => entry.kind === "transport" && entry.direction === direction);
        if (taken()) throw new MediaRpcError("conflict", `This endpoint already has a ${direction === "send" ? "sending" : "receiving"} transport.`);
        const worker = direction === "recv" ? receivingWorker(room) : room.worker;
        const entry: Extract<Entry, { kind: "transport" }> = { kind: "transport", handle: "", endpointId, direction, worker, connected: false, engine: undefined as unknown as EngineTransport };
        if (direction === "recv") {
          room.receivers++; usage[worker].receivers++;
          entry.release = () => { room.receivers--; usage[worker].receivers--; };
        }
        try {
          entry.engine = await ofEngine(() => room.engine.createTransport(reason => {
            if (room.objects.get(entry.handle) !== entry) return;
            drop(room, entry);
            report({ type: "object.closed", workspace: room.workspace, callId: room.callId, epoch: room.epoch, endpointId, kind: "transport", handle: entry.handle, reason });
          }, worker));
        } catch (error) { entry.release?.(); throw error; }
        entry.handle = entry.engine.id;
        if (rooms.get(room.callId) !== room || taken()) {
          entry.release?.();
          try { entry.engine.close(); } catch { /* Never entered the registry. */ }
          throw rooms.get(room.callId) !== room ? missing("room") : new MediaRpcError("conflict", "This endpoint already has that transport.");
        }
        register(room, entry);
        // An endpoint's lease starts with its first object: the workspace has just vouched for it by asking. An agent's
        // takes the agent's bound, never the room's lease, which may be minutes.
        startLease(room, endpointId);
        return { transportHandle: entry.handle, iceParameters: entry.engine.iceParameters, iceCandidates: entry.engine.iceCandidates, dtlsParameters: entry.engine.dtlsParameters };
      });
    },
    async "transport.connect"(request) {
      const room = roomOf(request), transport = own(room, request, "transportHandle", "transport");
      const dtlsParameters = record(request.dtlsParameters, "dtlsParameters");
      // The engine connects a transport once. A repeated request is answered as done; it cannot change the peer.
      if (!transport.connected) {
        await ofEngine(() => transport.engine.connect(dtlsParameters));
        transport.connected = true;
      }
      return { connected: true };
    },
    async "transport.restartIce"(request) {
      const room = roomOf(request), transport = own(room, request, "transportHandle", "transport");
      return { iceParameters: await ofEngine(() => transport.engine.restartIce()) };
    },
    async "transport.close"(request) { return { closed: closeOwn(request, "transportHandle", "transport") }; },
    "producer.create"(request) {
      const source = request.source as TrackSource;
      if (!trackSources.includes(source)) throw invalid("source is one of " + trackSources.join(", ") + ".");
      // A source has one kind: a screen is video and cannot be published as anything else (RTC-011).
      const kind = kindOfSource(source);
      if (request.kind !== kind) throw invalid(`A ${source} is ${kind}.`);
      const rtpParameters = record(request.rtpParameters, "rtpParameters");
      const endpointId = text(request.endpointId, "endpointId"), transportHandle = text(request.transportHandle, "transportHandle");
      return once(text(request.operationId, "operationId"), "producer.create", JSON.stringify([request.callId, request.epoch, endpointId, transportHandle, source]), async () => {
        const room = roomOf(request), transport = own(room, request, "transportHandle", "transport");
        if (transport.direction !== "send") throw invalid("A producer is made on a sending transport.");
        if (!transport.connected) throw new MediaRpcError("out_of_order", "Connect the transport before producing on it.");
        const publishing = () => owned(room, endpointId).some((entry) => entry.kind === "producer" && entry.source === source);
        if (publishing()) throw new MediaRpcError("conflict", `This endpoint already publishes its ${source}.`);
        const made = await ofEngine(() => transport.engine.produce({ kind, rtpParameters, paused: request.paused === true }));
        if (room.objects.get(transport.handle) !== transport || publishing()) {
          try { made.close(); } catch { /* Never entered the registry. */ }
          throw room.objects.get(transport.handle) !== transport ? missing("transport") : new MediaRpcError("conflict", `This endpoint already publishes its ${source}.`);
        }
        register(room, { kind: "producer", handle: made.id, endpointId, transport: transport.handle, source, engine: made });
        return { producerHandle: made.id };
      });
    },
    async "producer.pause"(request) {
      const room = roomOf(request);
      await ofEngine(() => own(room, request, "producerHandle", "producer").engine.pause());
      return { paused: true };
    },
    async "producer.resume"(request) {
      const room = roomOf(request);
      await ofEngine(() => own(room, request, "producerHandle", "producer").engine.resume());
      return { paused: false };
    },
    async "producer.close"(request) { return { closed: closeOwn(request, "producerHandle", "producer") }; },
    "consumer.create"(request) {
      const endpointId = text(request.endpointId, "endpointId"), transportHandle = text(request.transportHandle, "transportHandle");
      const producerHandle = text(request.producerHandle, "producerHandle");
      const rtpCapabilities = record(request.rtpCapabilities, "rtpCapabilities") as MediaRtpCapabilities;
      // An edge can request the missing mirror. Do not persist that transient miss as a failed operation.
      if (cascade?.role === "edge" && !operations.has(text(request.operationId, "operationId")) &&
        !roomOf(request).objects.has(producerHandle)) throw missing("producer");
      return once(text(request.operationId, "operationId"), "consumer.create", JSON.stringify([request.callId, request.epoch, endpointId, transportHandle, producerHandle]), async () => {
        const room = roomOf(request), transport = own(room, request, "transportHandle", "transport");
        if (transport.direction !== "recv") throw invalid("A consumer is made on a receiving transport.");
        // Only a producer of this room is found: another room's handle is as good as none (RTC-024).
        const producer = room.objects.get(producerHandle);
        if (!producer || producer.kind !== "producer") throw missing("producer");
        if (producer.endpointId === endpointId) throw invalid("An endpoint does not consume its own producer.");
        const consuming = () => owned(room, endpointId).some((entry) => entry.kind === "consumer" && entry.transport === transport.handle && entry.producer === producer.handle);
        if (consuming()) throw new MediaRpcError("conflict", "This endpoint already consumes that producer.");
        if (!await ofEngine(async () => room.engine.canConsume(producer.engine, rtpCapabilities))) {
          throw new MediaRpcError("unsupported_codec", "The receiver has none of the codecs this producer sends, and nothing transcodes.");
        }
        const worker = transport.worker ?? room.worker, release = reserve(worker);
        const made = await ofEngine(() => transport.engine.consume({ producer: producer.engine, rtpCapabilities })).catch(error => { release(); throw error; });
        if (room.objects.get(transport.handle) !== transport || room.objects.get(producer.handle) !== producer || consuming()) {
          release();
          try { made.close(); } catch { /* Never entered the registry. */ }
          throw missing(room.objects.get(producer.handle) !== producer ? "producer" : "transport");
        }
        register(room, { kind: "consumer", handle: made.id, endpointId, worker, release, transport: transport.handle, producer: producer.handle, engine: made });
        return { consumerHandle: made.id, kind: made.kind, rtpParameters: made.rtpParameters, paused: true };
      });
    },
    async "consumer.resume"(request) {
      const room = roomOf(request), consumer = own(room, request, "consumerHandle", "consumer");
      const transport = room.objects.get(consumer.transport);
      // Forwarding starts only once the receiver's transport is connected, so that its first frames are not lost (RTC-030).
      if (transport?.kind !== "transport" || !transport.connected) throw new MediaRpcError("out_of_order", "Connect the receiving transport before resuming a consumer.");
      await ofEngine(() => consumer.engine.resume());
      return { paused: false };
    },
    async "consumer.close"(request) { return { closed: closeOwn(request, "consumerHandle", "consumer") }; },
    "exit.create"(request) {
      const endpointId = text(request.endpointId, "endpointId"), producerHandle = text(request.producerHandle, "producerHandle");
      const target = record(request.target, "target");
      const ip = text(target.ip, "target.ip", 64), port = whole(target.port, "target.port");
      const rtcpPort = target.rtcpPort === undefined ? undefined : whole(target.rtcpPort, "target.rtcpPort");
      if (port < 1 || port > 65535 || (rtcpPort !== undefined && (rtcpPort < 1 || rtcpPort > 65535))) throw invalid("A target's ports are from 1 to 65535.");
      const srtp = request.srtp === undefined ? undefined : record(request.srtp, "srtp");
      if (srtp && (!(mediaSrtpSuites as readonly string[]).includes(String(srtp.cryptoSuite)) || typeof srtp.keyBase64 !== "string" || !/^[A-Za-z0-9+/]{40,64}={0,2}$/.test(srtp.keyBase64))) {
        throw invalid("srtp is a crypto suite of " + mediaSrtpSuites.join(", ") + " and its key in base64.");
      }
      // The scheduler assigned this address and checked it; the service checks it again, so that a workspace that was
      // misled, or a secret that leaked, still sends nothing anywhere the deployment did not allow (RTC-038).
      if (!exitAddressAllowed(ip, exitAddresses)) throw new MediaRpcError("forbidden", "This service sends tracks only to the recorder addresses its deployment allows.");
      if (!loopbackAddress(ip) && !srtp) throw new MediaRpcError("forbidden", "A track that leaves this host is sent with SRTP only.");
      return once(text(request.operationId, "operationId"), "exit.create", JSON.stringify([request.callId, request.epoch, endpointId, producerHandle, ip, port, rtcpPort ?? null]), async () => {
        const room = roomOf(request);
        if (!room.engine.createExit) throw new MediaRpcError("unavailable", "This media engine makes no exits.");
        const producer = room.objects.get(producerHandle);
        if (!producer || producer.kind !== "producer") throw missing("producer");
        const exporting = () => owned(room, endpointId).some((entry) => entry.kind === "exit" && entry.producer === producer.handle);
        if (exporting()) throw new MediaRpcError("conflict", "This recorder session already receives that producer.");
        // An exit is a consumer to the worker that forwards it: recording is planned for with the call (RTC-032).
        const release = reserve(room.worker);
        const made = await ofEngine(() => room.engine.createExit!({ producer: producer.engine, target: { ip, port, ...(rtcpPort ? { rtcpPort } : {}) },
          ...(srtp ? { srtp: { cryptoSuite: srtp.cryptoSuite as (typeof mediaSrtpSuites)[number], keyBase64: String(srtp.keyBase64) } } : {}) })).catch(error => { release(); throw error; });
        if (rooms.get(room.callId) !== room || room.objects.get(producer.handle) !== producer || exporting()) {
          release();
          try { made.close(); } catch { /* Never entered the registry. */ }
          throw missing(room.objects.get(producer.handle) !== producer ? "producer" : "room");
        }
        register(room, { kind: "exit", handle: made.id, endpointId, release, producer: producer.handle, engine: made });
        // A recorder session is leased from its first exit, as a device from its first transport.
        startLease(room, endpointId);
        return { exitHandle: made.id, kind: made.kind, rtpParameters: made.rtpParameters, paused: true, ...(srtp && made.sendSrtp && { sendSrtp: made.sendSrtp }) };
      });
    },
    async "exit.resume"(request) {
      const room = roomOf(request), exit = own(room, request, "exitHandle", "exit");
      await ofEngine(() => exit.engine.resume());
      return { paused: false };
    },
    async "exit.close"(request) { return { closed: closeOwn(request, "exitHandle", "exit") }; },
    "entry.create"(request) {
      const endpointId = text(request.endpointId, "endpointId");
      if (request.kind !== "audio" || request.trackSource !== "microphone") throw invalid("An entry carries an audio microphone track.");
      const source = record(request.source, "source");
      const ip = text(source.ip, "source.ip", 64), port = whole(source.port, "source.port");
      const rtcpPort = source.rtcpPort === undefined ? undefined : whole(source.rtcpPort, "source.rtcpPort");
      if (port < 1 || port > 65535 || (rtcpPort !== undefined && (rtcpPort < 1 || rtcpPort > 65535))) throw invalid("A source's ports are from 1 to 65535.");
      const rtpParameters = record(request.rtpParameters, "rtpParameters");
      const srtp = request.srtp === undefined ? undefined : record(request.srtp, "srtp");
      if (srtp && (!(mediaSrtpSuites as readonly string[]).includes(String(srtp.cryptoSuite)) || typeof srtp.keyBase64 !== "string" || !/^[A-Za-z0-9+/]{40,64}={0,2}$/.test(srtp.keyBase64))) {
        throw invalid("srtp is a crypto suite of " + mediaSrtpSuites.join(", ") + " and its key in base64.");
      }
      if (!exitAddressAllowed(ip, entryAddresses)) throw new MediaRpcError("forbidden", "This service accepts entries only from the addresses its deployment allows.");
      if (!loopbackAddress(ip) && !srtp) throw new MediaRpcError("forbidden", "An entry from another host must carry SRTP.");
      return once(text(request.operationId, "operationId"), "entry.create", JSON.stringify([request.callId, request.epoch, endpointId, ip, port, rtcpPort ?? null]), async () => {
        const room = roomOf(request);
        if (!room.engine.createEntry) throw new MediaRpcError("unavailable", "This media engine makes no entries.");
        const publishing = () => owned(room, endpointId).some((entry) => entry.kind === "producer" && entry.source === "microphone");
        if (publishing()) throw new MediaRpcError("conflict", "This endpoint already publishes its microphone.");
        const made = await ofEngine(() => room.engine.createEntry!({
          source: { ip, port, ...(rtcpPort ? { rtcpPort } : {}) }, kind: "audio", rtpParameters,
          ...(srtp ? { srtp: { cryptoSuite: srtp.cryptoSuite as (typeof mediaSrtpSuites)[number], keyBase64: String(srtp.keyBase64) } } : {}),
        }));
        if (rooms.get(room.callId) !== room || publishing()) {
          try { made.close(); } catch { /* Never entered the registry. */ }
          throw rooms.get(room.callId) !== room ? missing("room") : new MediaRpcError("conflict", "This endpoint already publishes its microphone.");
        }
        register(room, { kind: "entry", handle: made.id, endpointId, producer: made.producer.id, engine: made });
        register(room, { kind: "producer", handle: made.producer.id, endpointId, transport: made.id, source: "microphone", engine: made.producer });
        startLease(room, endpointId);
        return { entryHandle: made.id, producerHandle: made.producer.id, kind: "audio" as const, target: made.target, ...(srtp && made.sendSrtp && { sendSrtp: made.sendSrtp }) };
      });
    },
    async "entry.close"(request) { return { closed: closeOwn(request, "entryHandle", "entry") }; },
    async "endpoint.close"(request) {
      const room = roomOf(request), endpointId = text(request.endpointId, "endpointId");
      cancelImports(room, endpointId);
      let count = 0;
      for (const entry of owned(room, endpointId)) count += drop(room, entry);
      room.leases.delete(endpointId);
      room.agents.delete(endpointId);
      return { closed: count };
    },
    async "lease.renew"(request) {
      const seconds = whole(request.seconds, "seconds");
      if (seconds < 1 || seconds > MEDIA_LEASE_LIMIT) throw invalid(`seconds is from 1 to ${MEDIA_LEASE_LIMIT}.`);
      if (!Array.isArray(request.rooms) || request.rooms.length > 10_000) throw invalid("rooms is a list of at most 10000 rooms.");
      const until = now() + seconds * 1000, agentUntil = now() + Math.min(seconds, CALL_AGENT_BOUNDS.agentMediaLeaseSeconds) * 1000;
      let renewed = 0;
      const missingRooms: { callId: string; epoch: number }[] = [];
      for (const value of request.rooms) {
        const lease = record(value, "A room's lease");
        const callId = text(lease.callId, "callId"), epoch = whole(lease.epoch, "epoch");
        if (!Array.isArray(lease.endpoints)) throw invalid("endpoints is a list.");
        if (lease.agents !== undefined && !Array.isArray(lease.agents)) throw invalid("agents is a list.");
        const room = rooms.get(callId);
        if (!room || room.epoch !== epoch) { missingRooms.push({ callId, epoch }); continue; }
        if (room.relayUntil !== undefined) room.relayUntil = now() + MEDIA_LEASE_LIMIT * 1000;
        // An agent's endpoint is leased in every room and never for longer than its bound, whichever list names it.
        for (const endpoint of (lease.agents ?? []) as unknown[]) { const id = text(endpoint, "agent"); room.agents.add(id); room.leases.set(id, agentUntil); renewed++; }
        for (const endpoint of lease.endpoints) {
          const id = text(endpoint, "endpoint");
          if (room.agents.has(id)) room.leases.set(id, agentUntil);
          else if (room.leaseMs) room.leases.set(id, until);
          else continue;
          renewed++;
        }
      }
      return { renewed, missing: missingRooms };
    },
    async "events.read"(request) {
      const after = request.bootId !== undefined && request.bootId !== bootId ? 0 : Math.min(whole(request.after, "after"), sequence);
      const wait = Math.min(request.waitMs === undefined ? 0 : whole(request.waitMs, "waitMs"), MEDIA_RPC.waitMs);
      if (wait && !closed && !events.some((event) => event.sequence > after)) {
        await new Promise<void>((resolve) => {
          const wake = () => { clearTimeout(timer); waiting.delete(wake); resolve(); };
          const timer = setTimeout(wake, wait);
          waiting.add(wake);
        });
      }
      return { bootId, events: events.filter((event) => event.sequence > after) };
    },
  };

  /**
   * Ends the media of every endpoint whose lease ran out (RTC-025): its objects close, and each of its transports is
   * reported, so that the workspace, when it is there, tells the device. Answers how many endpoints that was.
   */
  function expire() {
    let ended = 0;
    const at = now();
    for (const room of [...rooms.values()]) {
      // A room made without a lease holds leases of agents' endpoints alone.
      for (const [endpointId, until] of [...room.leases]) {
        if (until > at) continue;
        room.leases.delete(endpointId);
        ended++;
        cancelImports(room, endpointId);
        const expired = owned(room, endpointId);
        for (const entry of expired) drop(room, entry);
        for (const entry of expired) {
          if (entry.kind !== "transport" && entry.kind !== "exit" && entry.kind !== "entry") continue;
          report({ type: "object.closed", workspace: room.workspace, callId: room.callId, epoch: room.epoch, endpointId, kind: entry.kind, handle: entry.handle, reason: "lease_expired" });
        }
      }
      if (room.relayUntil !== undefined && room.relayUntil <= at && !room.leases.size && !room.objects.size) {
        dropRoom(room);
        report({ type: "room.lost", workspace: room.workspace, callId: room.callId, epoch: room.epoch, reason: "lease_expired" });
      }
    }
    return ended;
  }
  const leaseTimer = leaseCheckMs > 0 ? setInterval(expire, leaseCheckMs) : undefined;
  leaseTimer?.unref();

  /** Closes an endpoint's own object. One that is gone, or another's, is answered the same: nothing closed. */
  function closeOwn(request: Record<string, unknown>, field: string, kind: Entry["kind"]) {
    const room = roomOf(request), endpointId = text(request.endpointId, "endpointId");
    const handle = text(request[field], field);
    if (kind === "producer") cancelImports(room, endpointId, undefined, handle);
    const entry = room.objects.get(handle);
    return !!entry && entry.kind === kind && entry.endpointId === endpointId && drop(room, entry) > 0;
  }

  return {
    nodeId, bootId,
    isMethod: (method: string): method is MediaRpcMethod => (mediaRpcMethods as readonly string[]).includes(method),
    /** Answers one request, already authenticated. Refusals are `MediaRpcError`s. */
    async handle<Method extends MediaRpcMethod>(method: Method, request: unknown): Promise<MediaRpc[Method]["response"]> {
      if (closed) throw new MediaRpcError("unavailable", "The media service is stopping.");
      return handlers[method](record(request, "The request"));
    },
    expire,
    /** What the registry holds, for the service's own tests and its status: nothing leaves the process through it. */
    inspectLoad: () => usage.map(load => ({ ...load })),
    inspect: () => [...rooms.values()].map((room) => ({ callId: room.callId, epoch: room.epoch, worker: room.worker, leases: Object.fromEntries(room.leases), agents: [...room.agents],
      objects: [...room.objects.values()].map(entry => {
        const { kind, handle, endpointId } = entry;
        const layers = entry.kind === "consumer" && entry.engine.layers;
        return { kind, handle, endpointId, ...(layers && entry.kind === "consumer" && {
          layers, sourceEndpoint: room.objects.get(entry.producer)?.endpointId,
        }) };
      }) })),
    async close() {
      closed = true;
      if (leaseTimer) clearInterval(leaseTimer);
      for (const wake of [...waiting]) wake();
      for (const room of [...rooms.values()]) dropRoom(room);
      await engine.close();
    },
  };
}
export type MediaService = ReturnType<typeof createMediaService>;
