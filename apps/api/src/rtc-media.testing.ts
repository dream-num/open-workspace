import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { kindOfSource, type TrackSource } from "@open-workspace/core/call";
import { CALL_AGENT_BOUNDS } from "@open-workspace/core/call-agent";
import {
  SIGNALING_PROTOCOL, SIGNALING_ROUTE, SIGNALING_VERSION,
  type SignalingChange, type SignalingClosed, type SignalingError, type SignalingEvent, type SignalingMethod, type SignalingPayloads, type SignalingResponse, type SignalingServerMessage,
} from "@open-workspace/core/call-signaling";
import {
  DEFAULT_EXIT_ADDRESSES, MEDIA_RPC, exitAddressAllowed, loopbackAddress, mediaRpcSigningText, mediaRpcStatus,
  type MediaEvent, type MediaExitTarget, type MediaNodeNetwork, type MediaRpcErrorBody, type MediaRpcErrorCode, type MediaRpcMethod, type MediaRtpCapabilities, type MediaRtpCodec, type MediaRtpParameters,
} from "@open-workspace/core/media-service";

/*
 * What the tests of calls' media share (R3): a stand-in for the media service, and a client of the signaling
 * channel.
 *
 * The stand-in speaks the internal RPC of platform/core/src/media-service.ts as services/media does, with the same
 * checks: the signature and the nonce, the epoch of a room, the call and the endpoint of every handle, one result per
 * operation, the order media needs, and codecs decided by name where mediasoup decides them by its router. It
 * forwards nothing. What it adds is what a test needs and a real service must never have: it can lose an answer,
 * lose a request, lose a room, start again, and say an event twice. services/media has its own tests of the real
 * registry, on mediasoup too.
 */

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, part: Parameters<typeof mediaRpcSigningText>[0]) => createHmac("sha256", secret).update(mediaRpcSigningText(part)).digest();
const mimes = (codecs: MediaRtpCodec[] | undefined) => (codecs ?? []).map((codec) => String(codec.mimeType).toLowerCase());

export const opus: MediaRtpCodec = { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 };
export const vp8: MediaRtpCodec = { kind: "video", mimeType: "video/VP8", clockRate: 90000 };
export const h264: MediaRtpCodec = { kind: "video", mimeType: "video/H264", clockRate: 90000, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f" } };
export const dtls = { role: "client", fingerprints: [{ algorithm: "sha-256", value: Array.from({ length: 32 }, () => "AB").join(":") }] };
/** What a device can receive, by its codecs. */
export const device = (...codecs: MediaRtpCodec[]): MediaRtpCapabilities => ({ codecs, headerExtensions: [] });
/** What a track is sent as. */
export const track = (codec: MediaRtpCodec, ssrc = Math.floor(Math.random() * 1e9)): MediaRtpParameters =>
  ({ mid: String(ssrc % 100), codecs: [{ ...codec, payloadType: 100 }], encodings: [{ ssrc }], rtcp: { cname: "test" } });

class Refusal extends Error {
  readonly code: MediaRpcErrorCode;
  readonly subject?: MediaRpcErrorBody["error"]["subject"];
  constructor(code: MediaRpcErrorCode, message: string, subject?: MediaRpcErrorBody["error"]["subject"]) { super(message); this.code = code; this.subject = subject; }
}
const missing = (subject: NonNullable<MediaRpcErrorBody["error"]["subject"]>) => new Refusal("not_found", `There is no such ${subject}.`, subject);

interface Entry { kind: "transport" | "producer" | "consumer" | "exit" | "entry"; handle: string; endpointId: string; direction?: "send" | "recv"; connected?: boolean; transport?: string; producer?: string; source?: TrackSource; sent?: MediaRtpParameters; paused?: boolean; target?: MediaExitTarget; entrySource?: MediaExitTarget; srtp?: boolean }
interface Room { callId: string; workspace: string; epoch: number; handle: string; objects: Map<string, Entry>; leaseMs?: number; leases: Map<string, number>; agents: Set<string> }
/** An endpoint's lease from its first object, as services/media starts it: an agent's endpoint takes the agent's bound. */
function startLease(room: Room, endpoint: string) {
  const ms = room.agents.has(endpoint) ? CALL_AGENT_BOUNDS.agentMediaLeaseSeconds * 1000 : room.leaseMs;
  if (ms && !room.leases.has(endpoint)) room.leases.set(endpoint, Date.now() + ms);
}
/**
 * `slow-answer`: done, and answered after the workspace's time limit of the tests. `lose-answer`: done, and the
 * connection cut instead of an answer. `lose-request`: never done. Each applies to the next request of its method.
 */
type Fault = "slow-answer" | "lose-answer" | "lose-request";
const SLOW_MS = 1600;

/**
 * `network`: what the stand-in says of its media ports and of leases, as services/media does; without it, it says neither.
 * `exitAddresses`: where it sends tracks to a recorder (R5), as services/media's `WORKSPACE_RTC_EXIT_ADDRESSES`.
 */
export async function mediaStandIn(context: TestContext, secret: string, network?: MediaNodeNetwork, exitAddresses: readonly string[] = DEFAULT_EXIT_ADDRESSES, relay?: "origin" | "edge") {
  let bootId = randomUUID();
  const rooms = new Map<string, Room>();
  const operations = new Map<string, { method: string; answer?: unknown; error?: MediaRpcErrorBody["error"] }>();
  const nonces = new Set<string>();
  let events: MediaEvent[] = [];
  let sequence = 0;
  let waiting: (() => void)[] = [];
  const faults = new Map<string, Fault[]>();
  /** Every authenticated request, in the order they came. */
  const calls: { method: MediaRpcMethod; request: Record<string, unknown> }[] = [];
  /** Requests that were refused before anything was done: a wrong or missing signature, a nonce seen before. */
  let refused = 0;
  /** Makes `events.read` say again what was read already, as a delivery at least once may. */
  let repeat = false;

  function roomOf(request: Record<string, unknown>) {
    const room = rooms.get(String(request.callId));
    if (!room || Number(request.epoch) > room.epoch) throw missing("room");
    if (Number(request.epoch) < room.epoch) throw new Refusal("stale_epoch", "This room was placed again under a newer epoch.");
    return room;
  }
  function own(room: Room, request: Record<string, unknown>, field: string, kind: Entry["kind"]) {
    const entry = room.objects.get(String(request[field]));
    if (!entry || entry.kind !== kind || entry.endpointId !== request.endpointId) throw missing(kind);
    return entry;
  }
  function drop(room: Room, entry: Entry): number {
    if (!room.objects.delete(entry.handle)) return 0;
    let count = 1;
    for (const other of [...room.objects.values()]) if (other.transport === entry.handle || other.producer === entry.handle) count += drop(room, other);
    return count;
  }
  function report(event: Record<string, unknown> & { type: MediaEvent["type"] }) {
    events.push({ sequence: ++sequence, at: Date.now(), ...event } as MediaEvent);
    for (const wake of waiting.splice(0)) wake();
  }
  async function once(request: Record<string, unknown>, method: string, work: () => unknown) {
    const id = String(request.operationId);
    const known = operations.get(id);
    if (known) {
      if (known.method !== method) throw new Refusal("conflict", "This operation id belongs to another request.");
      if (known.error) throw new Refusal(known.error.code, known.error.message, known.error.subject);
      return known.answer;
    }
    try {
      const answer = work();
      operations.set(id, { method, answer });
      return answer;
    } catch (error) {
      if (relay === "edge" && method === "consumer.create" && error instanceof Refusal && error.subject === "producer") throw error;
      if (error instanceof Refusal && error.code !== "capacity" && error.code !== "unavailable") operations.set(id, { method, error: { code: error.code, message: error.message, ...(error.subject ? { subject: error.subject } : {}) } });
      throw error;
    }
  }
  const closeOwn = (request: Record<string, unknown>, field: string, kind: Entry["kind"]) => {
    const room = roomOf(request), entry = room.objects.get(String(request[field]));
    return { closed: !!entry && entry.kind === kind && entry.endpointId === request.endpointId && drop(room, entry) > 0 };
  };

  let entryPort = 45_000;
  const peers = new WeakMap<Room, string>();
  function relayRoom(request: Record<string, unknown>) {
    if (!relay) throw new Refusal("forbidden", "No cascade configured.");
    return roomOf(request);
  }
  const methods: Record<MediaRpcMethod, (request: Record<string, unknown>) => unknown> = {
    "pipe.offer": request => ({ ip: "127.0.0.1", port: 44000, srtp: { cryptoSuite: "AEAD_AES_256_GCM", keyBase64: relayRoom(request).handle } }),
    "pipe.connect": request => {
      const room = relayRoom(request), peer = JSON.stringify(request.peer);
      if (peers.has(room) && peers.get(room) !== peer) throw new Refusal("conflict", "This epoch already has another peer.");
      peers.set(room, peer);
      return { connected: true };
    },
    "pipe.export": request => {
      const producer = relayRoom(request).objects.get(String(request.producerHandle));
      if (producer?.kind !== "producer") throw missing("producer");
      return { producerHandle: producer.handle, endpointId: producer.endpointId, transportHandle: producer.transport,
        kind: "audio", source: producer.source, rtpParameters: producer.sent };
    },
    "pipe.import": request => {
      const room = relayRoom(request), source = request.track as { producerHandle: string; endpointId: string; transportHandle: string; source: TrackSource; rtpParameters: MediaRtpParameters };
      room.objects.set(source.producerHandle, { kind: "producer", handle: source.producerHandle, endpointId: source.endpointId,
        transport: source.transportHandle, source: source.source, sent: source.rtpParameters });
      return { ready: true };
    },
    "pipe.detach": request => {
      const room = relayRoom(request);
      let closed = 0;
      for (const item of room.objects.values()) {
        if (item.kind === "producer" && item.transport === request.transportHandle && item.endpointId === request.endpointId) closed += drop(room, item);
      }
      return { closed };
    },
    "node.describe": () => ({ protocol: MEDIA_RPC.version, nodeId: "stand-in", bootId, ...(relay && { cascade: { role: relay, group: "test" } }), engine: { name: "stand-in", version: "0" }, rooms: rooms.size, consumers: 0, capacity: { workers: 1, consumersPerWorker: 500 },
      ...(network !== undefined ? { leases: true, network } : {}), ...(exitAddresses.length ? { exits: { addresses: [...exitAddresses] }, entries: { addresses: [...exitAddresses] } } : {}) }),
    "room.create": (request) => once(request, "room.create", () => {
      const callId = String(request.callId), epoch = Number(request.epoch), current = rooms.get(callId);
      if (current && epoch < current.epoch) throw new Refusal("stale_epoch", "This call's room is at a newer epoch.");
      const room = current && current.epoch === epoch ? current : { callId, workspace: String(request.workspace), epoch, handle: randomUUID(), objects: new Map<string, Entry>(),
        leases: new Map<string, number>(), agents: new Set<string>(), ...(request.leaseSeconds ? { leaseMs: Number(request.leaseSeconds) * 1000 } : {}) };
      rooms.set(callId, room);
      return { roomHandle: room.handle, nodeId: "stand-in", bootId, epoch, routerRtpCapabilities: device(opus, vp8, h264) };
    }),
    "room.close": (request) => once(request, "room.close", () => {
      const room = rooms.get(String(request.callId));
      if (!room || room.epoch < Number(request.epoch)) return { closed: false };
      if (room.epoch > Number(request.epoch)) throw new Refusal("stale_epoch", "This call's room is at a newer epoch.");
      rooms.delete(room.callId);
      return { closed: true };
    }),
    "operation.get": (request) => {
      const known = operations.get(String(request.operationId));
      if (!known) return { state: "unknown" };
      return known.error ? { state: "failed", method: known.method, error: known.error } : { state: "done", method: known.method, response: known.answer };
    },
    "transport.create": (request) => once(request, "transport.create", () => {
      const room = roomOf(request);
      if ([...room.objects.values()].some((entry) => entry.kind === "transport" && entry.endpointId === request.endpointId && entry.direction === request.direction)) throw new Refusal("conflict", "This endpoint already has that transport.");
      const entry: Entry = { kind: "transport", handle: "t-" + randomUUID(), endpointId: String(request.endpointId), direction: request.direction as "send" | "recv", connected: false };
      room.objects.set(entry.handle, entry);
      startLease(room, entry.endpointId);
      return { transportHandle: entry.handle, iceParameters: { usernameFragment: entry.handle, password: "ice" }, iceCandidates: [{ ip: "127.0.0.1", port: 44000, protocol: "udp" }], dtlsParameters: { role: "auto", fingerprints: dtls.fingerprints } };
    }),
    "transport.connect": (request) => {
      const transport = own(roomOf(request), request, "transportHandle", "transport");
      if (!Array.isArray((request.dtlsParameters as { fingerprints?: unknown })?.fingerprints)) throw new Refusal("invalid_request", "dtlsParameters need fingerprints.");
      transport.connected = true;
      return { connected: true };
    },
    "transport.restartIce": (request) => { own(roomOf(request), request, "transportHandle", "transport"); return { iceParameters: { usernameFragment: randomUUID(), password: "ice" } }; },
    "transport.close": (request) => closeOwn(request, "transportHandle", "transport"),
    "producer.create": (request) => once(request, "producer.create", () => {
      const room = roomOf(request), transport = own(room, request, "transportHandle", "transport"), source = request.source as TrackSource;
      if (request.kind !== kindOfSource(source) || transport.direction !== "send") throw new Refusal("invalid_request", "That source is not sent this way.");
      if (!transport.connected) throw new Refusal("out_of_order", "Connect the transport before producing on it.");
      const sent = request.rtpParameters as MediaRtpParameters;
      if (!mimes(sent.codecs).some((mime) => mimes([opus, vp8, h264]).includes(mime))) throw new Refusal("invalid_request", "The router has none of these codecs.");
      if ([...room.objects.values()].some((entry) => entry.kind === "producer" && entry.endpointId === request.endpointId && entry.source === source)) throw new Refusal("conflict", "This endpoint already publishes that source.");
      const entry: Entry = { kind: "producer", handle: "p-" + randomUUID(), endpointId: String(request.endpointId), transport: transport.handle, source, sent, paused: request.paused === true };
      room.objects.set(entry.handle, entry);
      return { producerHandle: entry.handle };
    }),
    "producer.pause": (request) => { own(roomOf(request), request, "producerHandle", "producer").paused = true; return { paused: true }; },
    "producer.resume": (request) => { own(roomOf(request), request, "producerHandle", "producer").paused = false; return { paused: false }; },
    "producer.close": (request) => closeOwn(request, "producerHandle", "producer"),
    "consumer.create": (request) => once(request, "consumer.create", () => {
      const room = roomOf(request), transport = own(room, request, "transportHandle", "transport");
      const producer = room.objects.get(String(request.producerHandle));
      if (!producer || producer.kind !== "producer") throw missing("producer");
      if (transport.direction !== "recv" || producer.endpointId === request.endpointId) throw new Refusal("invalid_request", "That track is not received this way.");
      if ([...room.objects.values()].some((entry) => entry.kind === "consumer" && entry.transport === transport.handle && entry.producer === producer.handle)) throw new Refusal("conflict", "This endpoint already consumes that producer.");
      if (!mimes(producer.sent?.codecs).some((mime) => mimes((request.rtpCapabilities as MediaRtpCapabilities).codecs).includes(mime))) {
        throw new Refusal("unsupported_codec", "The receiver has none of the codecs this producer sends, and nothing transcodes.");
      }
      const entry: Entry = { kind: "consumer", handle: "c-" + randomUUID(), endpointId: String(request.endpointId), transport: transport.handle, producer: producer.handle, paused: true };
      room.objects.set(entry.handle, entry);
      return { consumerHandle: entry.handle, kind: kindOfSource(producer.source!), rtpParameters: producer.sent, paused: true };
    }),
    "consumer.resume": (request) => {
      const room = roomOf(request), consumer = own(room, request, "consumerHandle", "consumer");
      if (!room.objects.get(consumer.transport!)?.connected) throw new Refusal("out_of_order", "Connect the receiving transport before resuming a consumer.");
      consumer.paused = false;
      return { paused: false };
    },
    "consumer.close": (request) => closeOwn(request, "consumerHandle", "consumer"),
    "endpoint.close": (request) => {
      const room = roomOf(request);
      let closed = 0;
      for (const entry of [...room.objects.values()]) if (entry.endpointId === request.endpointId) closed += drop(room, entry);
      room.leases.delete(String(request.endpointId));
      room.agents.delete(String(request.endpointId));
      return { closed };
    },
    "lease.renew": (request) => {
      const missingRooms: { callId: string; epoch: number }[] = [];
      let renewed = 0;
      // An agent's endpoint is leased in every room and for the agent's bound at most, as services/media does it.
      const agentMs = Math.min(Number(request.seconds), CALL_AGENT_BOUNDS.agentMediaLeaseSeconds) * 1000;
      for (const lease of request.rooms as { callId: string; epoch: number; endpoints: string[]; agents?: string[] }[]) {
        const room = rooms.get(lease.callId);
        if (!room || room.epoch !== lease.epoch) { missingRooms.push({ callId: lease.callId, epoch: lease.epoch }); continue; }
        for (const endpoint of lease.agents ?? []) { room.agents.add(endpoint); room.leases.set(endpoint, Date.now() + agentMs); renewed++; }
        for (const endpoint of lease.endpoints) {
          if (room.agents.has(endpoint)) room.leases.set(endpoint, Date.now() + agentMs);
          else if (room.leaseMs) room.leases.set(endpoint, Date.now() + Number(request.seconds) * 1000);
          else continue;
          renewed++;
        }
      }
      return { renewed, missing: missingRooms };
    },
    "exit.create": (request) => {
      const target = request.target as MediaExitTarget;
      if (!exitAddressAllowed(String(target?.ip), exitAddresses)) throw new Refusal("forbidden", "This service sends tracks only to the recorder addresses its deployment allows.");
      if (!loopbackAddress(String(target.ip)) && !request.srtp) throw new Refusal("forbidden", "A track that leaves this host is sent with SRTP only.");
      return once(request, "exit.create", () => {
        const room = roomOf(request), producer = room.objects.get(String(request.producerHandle));
        if (!producer || producer.kind !== "producer") throw missing("producer");
        if ([...room.objects.values()].some((entry) => entry.kind === "exit" && entry.endpointId === request.endpointId && entry.producer === producer.handle)) throw new Refusal("conflict", "This recorder session already receives that producer.");
        const entry: Entry = { kind: "exit", handle: "x-" + randomUUID(), endpointId: String(request.endpointId), producer: producer.handle, target, paused: true, srtp: !!request.srtp };
        room.objects.set(entry.handle, entry);
        startLease(room, entry.endpointId);
        return { exitHandle: entry.handle, kind: kindOfSource(producer.source!), rtpParameters: producer.sent, paused: true, ...(request.srtp ? { sendSrtp: request.srtp } : {}) };
      });
    },
    "exit.resume": (request) => { own(roomOf(request), request, "exitHandle", "exit").paused = false; return { paused: false }; },
    "exit.close": (request) => closeOwn(request, "exitHandle", "exit"),
    "entry.create": (request) => {
      const source = request.source as MediaExitTarget;
      if (!exitAddressAllowed(String(source?.ip), exitAddresses)) throw new Refusal("forbidden", "This service accepts entries only from the addresses its deployment allows.");
      if (!loopbackAddress(String(source.ip)) && !request.srtp) throw new Refusal("forbidden", "An entry from another host must carry SRTP.");
      return once(request, "entry.create", () => {
        const room = roomOf(request);
        if ([...room.objects.values()].some((entry) => entry.kind === "producer" && entry.endpointId === request.endpointId && entry.source === "microphone")) {
          throw new Refusal("conflict", "This endpoint already publishes its microphone.");
        }
        const entryHandle = "e-" + randomUUID(), producerHandle = "p-" + randomUUID();
        const target: MediaExitTarget = { ip: "127.0.0.1", port: entryPort++ };
        const sent = request.rtpParameters as MediaRtpParameters;
        room.objects.set(entryHandle, { kind: "entry", handle: entryHandle, endpointId: String(request.endpointId), producer: producerHandle, target, entrySource: source, srtp: !!request.srtp });
        room.objects.set(producerHandle, { kind: "producer", handle: producerHandle, endpointId: String(request.endpointId), transport: entryHandle, source: "microphone", sent, paused: false });
        startLease(room, String(request.endpointId));
        return { entryHandle, producerHandle, kind: "audio", target, ...(request.srtp ? { sendSrtp: request.srtp } : {}) };
      });
    },
    "entry.close": (request) => closeOwn(request, "entryHandle", "entry"),
    "events.read": async (request) => {
      const after = repeat || (request.bootId !== undefined && request.bootId !== bootId) ? 0 : Number(request.after);
      if (Number(request.waitMs) > 0 && !events.some((event) => event.sequence > after)) {
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, Math.min(Number(request.waitMs), 2000)); waiting.push(() => { clearTimeout(timer); resolve(); }); });
      }
      return { bootId, events: events.filter((event) => event.sequence > after) };
    },
  };

  function send(response: ServerResponse, status: number, body: unknown, signed?: { method: string; nonce: string }) {
    const text = JSON.stringify(body), timestamp = String(Date.now());
    response.writeHead(status, { "content-type": "application/json", ...(signed ? {
      [MEDIA_RPC.headers.timestamp]: timestamp,
      [MEDIA_RPC.headers.signature]: sign(secret, { direction: "response", method: signed.method, timestamp, nonce: signed.nonce, bodySha256: sha256(text) }).toString("base64url"),
    } : {}) });
    response.end(text);
  }
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk as Buffer);
    const body = Buffer.concat(parts), method = (request.url ?? "").replace(/^\/rpc\//, "") as MediaRpcMethod;
    const header = (name: string) => String(request.headers[name] ?? "");
    const timestamp = header(MEDIA_RPC.headers.timestamp), nonce = header(MEDIA_RPC.headers.nonce), given = Buffer.from(header(MEDIA_RPC.headers.signature), "base64url");
    const expected = sign(secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) });
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || Math.abs(Date.now() - Number(timestamp)) > MEDIA_RPC.skewSeconds * 1000 || nonces.has(nonce)) {
      refused++;
      return send(response, 401, { error: { code: "unauthenticated", message: "This service answers the workspace it belongs to." } });
    }
    nonces.add(nonce);
    const input = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    const fault = faults.get(method)?.shift();
    if (fault === "lose-request") return void response.destroy();
    calls.push({ method, request: input });
    try {
      if (!methods[method]) throw new Refusal("invalid_request", "There is no such method.");
      const answer = await methods[method](input);
      if (fault === "lose-answer") return void response.destroy();
      if (fault === "slow-answer") await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
      send(response, 200, answer, { method, nonce });
    } catch (error) {
      if (fault === "lose-answer") return void response.destroy();
      if (!(error instanceof Refusal)) throw error;
      send(response, mediaRpcStatus[error.code], { error: { code: error.code, message: error.message, ...(error.subject ? { subject: error.subject } : {}) } }, { method, nonce });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { for (const wake of waiting.splice(0)) wake(); server.closeAllConnections(); server.close(() => resolve()); }));
  const count = (method: MediaRpcMethod, where: (request: Record<string, unknown>) => boolean = () => true) => calls.filter((call) => call.method === method && where(call.request)).length;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls, count,
    refused: () => refused,
    /** The next request of this method goes wrong in this way. */
    fail(method: MediaRpcMethod, fault: Fault) { faults.set(method, [...faults.get(method) ?? [], fault]); },
    room: (callId: string) => rooms.get(callId),
    /** What a room holds, as `kind endpoint` lines, or of one kind as its entries. */
    objects: (callId: string, kind?: Entry["kind"]) => [...rooms.get(callId)?.objects.values() ?? []].filter((entry) => !kind || entry.kind === kind),
    /** The room is gone with everything in it, as when its worker dies, and the service says so. */
    lose(callId: string, reason = "worker_died") {
      const room = rooms.get(callId);
      assert.ok(room, "There is no room to lose.");
      rooms.delete(callId);
      report({ type: "room.lost", workspace: room.workspace, callId, epoch: room.epoch, reason });
    },
    /** A peer's connection ended: the transport and what was on it close, and the service says so. */
    hangUp(callId: string, transportHandle: string, reason = "dtls_closed") {
      const room = rooms.get(callId)!, entry = room.objects.get(transportHandle)!;
      drop(room, entry);
      report({ type: "object.closed", workspace: room.workspace, callId, epoch: room.epoch, endpointId: entry.endpointId, kind: "transport", handle: transportHandle, reason });
    },
    /** What the service holds of a room's leases: by endpoint, until when. */
    leases: (callId: string) => Object.fromEntries(rooms.get(callId)?.leases ?? []),
    /** The endpoints of a room the workspace said are agents'. */
    agents: (callId: string) => [...rooms.get(callId)?.agents ?? []],
    /**
     * Whether an exit sends to this address now, as the call voice service's stand-in asks before it hears a track
     * (MA2): resumed, and its producer not paused. A muted microphone sends nothing.
     */
    sendsTo(target: MediaExitTarget) {
      for (const room of rooms.values()) for (const entry of room.objects.values()) {
        if (entry.kind !== "exit" || entry.paused || entry.target?.ip !== target.ip || entry.target.port !== target.port) continue;
        const producer = [...room.objects.values()].find((other) => other.kind === "producer" && other.handle === entry.producer);
        if (producer && !producer.paused) return true;
      }
      return false;
    },
    /** Ends, as services/media does every second, the media of every endpoint whose lease ran out, and says so. */
    expire() {
      let ended = 0;
      for (const room of rooms.values()) for (const [endpointId, until] of [...room.leases]) {
        if (until > Date.now()) continue;
        room.leases.delete(endpointId);
        ended++;
        for (const entry of [...room.objects.values()].filter((other) => other.endpointId === endpointId && (other.kind === "transport" || other.kind === "exit" || other.kind === "entry"))) {
          drop(room, entry);
          report({ type: "object.closed", workspace: room.workspace, callId: room.callId, epoch: room.epoch, endpointId, kind: entry.kind as "transport" | "exit" | "entry", handle: entry.handle, reason: "lease_expired" });
        }
      }
      return ended;
    },
    /** The service starts again: it holds nothing, and says so to nobody. */
    restart() { bootId = randomUUID(); rooms.clear(); operations.clear(); events = []; sequence = 0; for (const wake of waiting.splice(0)) wake(); },
    /** From now on what was read is read again, each time. */
    repeatEvents(on: boolean) { repeat = on; for (const wake of waiting.splice(0)) wake(); },
    /** A request of the test's own, signed with the secret, with another one, or with `null` not at all, for what only the service can say. */
    async direct(method: MediaRpcMethod, input: unknown, withSecret: string | null = secret) {
      const body = JSON.stringify(input), timestamp = String(Date.now()), nonce = randomUUID().replaceAll("-", "");
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/rpc/${method}`, { method: "POST", body, headers: withSecret === null ? {} : {
        [MEDIA_RPC.headers.timestamp]: timestamp, [MEDIA_RPC.headers.nonce]: nonce,
        [MEDIA_RPC.headers.signature]: sign(withSecret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }).toString("base64url"),
      } });
      return { status: response.status, body: await response.json() as Record<string, unknown> & Partial<MediaRpcErrorBody> };
    },
  };
}
export type MediaStandIn = Awaited<ReturnType<typeof mediaStandIn>>;

type Sent<Method extends SignalingMethod> = { result?: SignalingPayloads[Method]["result"]; error?: SignalingError; raw: SignalingResponse };
export interface SignalingClientOptions { callId: string; endpointId: string; mediaEpoch: number }

/** A client of the signaling channel: what it was sent, and requests answered by their `requestId`. */
export async function signalingClient(context: TestContext, port: number, headers: Record<string, string>, at: SignalingClientOptions, protocols: string[] = [SIGNALING_PROTOCOL]) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${SIGNALING_ROUTE}`, { protocols, headers } as unknown as string[]);
  const received: SignalingServerMessage[] = [];
  const waiting: (() => void)[] = [];
  socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); waiting.splice(0).forEach((wake) => wake()); };
  const closed = new Promise<{ code: number; reason: string }>((resolve) => { socket.onclose = (event) => { waiting.splice(0).forEach((wake) => wake()); resolve({ code: event.code, reason: event.reason }); }; });
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The signaling channel did not open.")); });
  context.after(() => socket.close());
  async function until<T>(find: () => T | undefined, what: string, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (Date.now() > end) assert.fail(`${what} did not come within ${ms} ms: ${JSON.stringify(received.slice(-6))}`);
      await new Promise<void>((resolve) => { waiting.push(resolve); setTimeout(resolve, 50); });
    }
  }
  type Change = Partial<{ requestId: string; operationId: string; callId: string; endpointId: string; mediaEpoch: number; version: number }>;
  /** The call, the endpoint and the epoch the next requests name: a test changes them as a client learns of a new epoch. */
  const current = { ...at };
  async function request<Method extends SignalingMethod>(method: Method, payload: SignalingPayloads[Method]["request"], change: Change = {}): Promise<Sent<Method>> {
    const requestId = change.requestId ?? randomUUID();
    const sent = received.length;
    socket.send(JSON.stringify({ version: SIGNALING_VERSION, requestId, operationId: randomUUID(), ...current, method, payload, ...change }));
    const raw = await until(() => received.slice(sent).find((message): message is SignalingResponse => "requestId" in message && message.requestId === requestId), `The answer to ${method}`);
    return { result: raw.result as SignalingPayloads[Method]["result"], error: raw.error, raw };
  }
  /** A request that must succeed. */
  async function ok<Method extends SignalingMethod>(method: Method, payload: SignalingPayloads[Method]["request"], change: Change = {}) {
    const answer = await request(method, payload, change);
    assert.equal(answer.error, undefined, `${method}: ${JSON.stringify(answer.error)}`);
    return answer.result!;
  }
  /** A request that must be refused, with this code and reason. */
  async function refused<Method extends SignalingMethod>(method: Method, payload: SignalingPayloads[Method]["request"], code: string, reason?: string, change: Change = {}) {
    const answer = await request(method, payload, change);
    assert.deepEqual([answer.error?.code, answer.error?.reason], [code, reason], `${method}: ${JSON.stringify(answer.raw)}`);
    return answer.error!;
  }
  /** Every change the server sent so far, in order. */
  const changes = (): SignalingChange[] => received.filter((message): message is SignalingEvent => "event" in message && message.event === "changes").flatMap((message) => message.changes);
  return {
    socket, received, closed, at: current, until, request, ok, refused, changes,
    /** Sends a request as it is, wrong fields and all. */
    raw: (message: unknown) => socket.send(typeof message === "string" ? message : JSON.stringify(message)),
    answerTo: (requestId: string) => until(() => received.find((message): message is SignalingResponse => "requestId" in message && message.requestId === requestId), `The answer to ${requestId}`),
    /** Waits for a change of this type that holds. */
    change: <Type extends SignalingChange["type"]>(type: Type, where: (change: Extract<SignalingChange, { type: Type }>) => boolean = () => true) =>
      until(() => changes().find((change): change is Extract<SignalingChange, { type: Type }> => change.type === type && where(change as Extract<SignalingChange, { type: Type }>)), `The change ${type}`),
    /** The message the server ends a session with. */
    ended: () => until(() => received.find((message): message is SignalingClosed => "event" in message && message.event === "closed"), "The end of the session"),
    /** Opens the sending and the receiving transport, the sending one connected, as a device that joined does. */
    async transports(capabilities: MediaRtpCapabilities) {
      const send = (await ok("transport.create", { direction: "send" })).transport;
      const recv = (await ok("transport.create", { direction: "recv", rtpCapabilities: capabilities })).transport;
      await ok("transport.connect", { transport: send.id, dtlsParameters: dtls });
      return { send: send.id, recv: recv.id };
    },
  };
}
export type SignalingClient = Awaited<ReturnType<typeof signalingClient>>;
