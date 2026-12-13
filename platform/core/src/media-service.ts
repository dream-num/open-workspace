import type { TrackSource } from "./call.ts";

/*
 * The media service's internal RPC (R3; docs/requirements-rtc-meet.md, RTC-003, RTC-015, RTC-019 to RTC-021, RTC-024,
 * RTC-061): what the workspace's control plane and a media service say to each other. The project's own service is
 * services/media, on mediasoup; any service that speaks this protocol can take its place, which is configuration
 * (`rtc.mediaUrl`). It is written here because both sides are packages of their own and neither imports the other.
 *
 * - Only the workspace calls it, never a browser or an app (RTC-023). Every request is `POST <url>/rpc/<method>` with
 *   a JSON body, signed with the deployment's shared secret (`rtc.mediaSecret`): HMAC-SHA-256 over
 *   `mediaRpcSigningText`, with a timestamp the service accepts for `MEDIA_RPC.skewSeconds` and a nonce it accepts
 *   once. The answer is signed the same way over the request's nonce, so the workspace knows the answer came from a
 *   holder of the secret too. A request without a valid signature is refused before anything is read from it.
 * - A room is a call's media at one epoch. Every request names the call and the epoch it acts for, and the service
 *   refuses an epoch older than the room's as `stale_epoch`: an old node or an old command cannot act on a new room
 *   (RTC-019). Creating a room at a higher epoch closes the older one.
 * - Every object, a transport, a producer or a consumer, is kept in the service's registry under its call, endpoint
 *   and epoch, and each request that uses one names all three: a handle used from another call, endpoint or epoch is
 *   `not_found`, the same answer as for a handle that does not exist (RTC-024).
 * - A request that makes something carries an `operationId`. Sent again it answers what the first one made, and
 *   `operation.get` answers what became of it, so that a caller whose request timed out learns the real result
 *   instead of assuming there was none (RTC-020).
 * - The service says what happened on its own, a transport that closed, a worker that died, through `events.read`,
 *   which the workspace polls: events are numbered within one start of the service (`bootId`) and delivered at least
 *   once, and the workspace applies each by what it names, so a repeated one changes nothing (RTC-018).
 * - Media goes on only while the workspace says it may (R4; RTC-025, section 9.1). A room made with `leaseSeconds`
 *   gives each endpoint a lease from its first object on, which `lease.renew` extends for the endpoints the
 *   workspace still admits. An endpoint whose lease runs out loses everything it has in the room, reported as
 *   `object.closed` with the reason `lease_expired`: when the workspace is gone, or a revocation never reached the
 *   service, publishing and subscribing stop within the lease all the same. An agent's endpoint has a lease of its
 *   own, three seconds at most, in every room (`MediaLease.agents`).
 *
 * - A recorder gets media only through an exit (R5; RTC-038): a plain RTP transport and a paused consumer of one
 *   producer, sending to the address the workspace's scheduler assigned and checked. The service sends only to the
 *   addresses its deployment allows (`MediaNode.exits`), never with comedia, and resumes the exit once the workspace
 *   says the recorder is ready. An exit belongs to its recorder session the way an object belongs to an endpoint,
 *   and is leased as an endpoint is: the workspace renews it with `lease.renew` while the recording runs. It closes
 *   with its producer and its room.
 *
 * The RTP, ICE and DTLS shapes are what WebRTC and the media engine define; this contract carries them as they are
 * and names only the fields the workspace reads.
 */

export const MEDIA_RPC = {
  /** The version of this protocol; `node.describe` answers the one a service speaks. */
  version: 1,
  /** How far a request's timestamp may be from the service's clock, in seconds. */
  skewSeconds: 60,
  /** The shortest shared secret either side accepts, in bytes. */
  secretBytes: 32,
  /** The largest request or answer, in bytes. */
  bodyBytes: 512 * 1024,
  /** How long `events.read` may wait for an event, at most, in milliseconds. */
  waitMs: 25_000,
  headers: { timestamp: "x-workspace-media-timestamp", nonce: "x-workspace-media-nonce", signature: "x-workspace-media-signature" },
} as const;

export const mediaServiceRoutes = { ready: "health/ready", rpc: (method: MediaRpcMethod) => `rpc/${method}` } as const;

/**
 * The text both sides sign. `direction` keeps a request's signature from being replayed as an answer, and the body
 * goes in as its SHA-256 in hex, which each side computes with its own platform's crypto.
 */
export const mediaRpcSigningText = (part: { direction: "request" | "response"; method: string; timestamp: string; nonce: string; bodySha256: string }) =>
  ["open-workspace-media-rpc-v1", part.direction, part.method, part.timestamp, part.nonce, part.bodySha256].join("\n");

export const mediaRpcErrors = ["unauthenticated", "invalid_request", "not_found", "stale_epoch", "conflict", "out_of_order", "unsupported_codec", "capacity", "unavailable", "forbidden"] as const;
export type MediaRpcErrorCode = (typeof mediaRpcErrors)[number];
/** The HTTP status each error is answered with. */
export const mediaRpcStatus: Record<MediaRpcErrorCode, number> = {
  unauthenticated: 401, invalid_request: 400, not_found: 404, stale_epoch: 409, conflict: 409, out_of_order: 409, unsupported_codec: 422, capacity: 503, unavailable: 503,
  // An exit to an address the deployment does not allow (R5; RTC-038).
  forbidden: 403,
};
/** `subject` says what a `not_found` did not find: a missing room means the call has to be placed again, a missing object only that it is gone. */
export interface MediaRpcErrorBody { error: { code: MediaRpcErrorCode; message: string; subject?: "room" | "transport" | "producer" | "consumer" | "exit" | "entry" } }

export interface MediaRtpCodec { kind?: "audio" | "video"; mimeType: string; clockRate?: number; channels?: number; parameters?: Record<string, unknown>; [field: string]: unknown }
export interface MediaRtpCapabilities { codecs?: MediaRtpCodec[]; headerExtensions?: unknown[]; [field: string]: unknown }
export interface MediaRtpParameters { codecs?: MediaRtpCodec[]; encodings?: unknown[]; [field: string]: unknown }
export type MediaIceParameters = Record<string, unknown>;
export type MediaIceCandidate = Record<string, unknown>;
export type MediaDtlsParameters = Record<string, unknown>;

/** Names the room a request acts for and the epoch it believes current. */
export interface MediaRoomRef { callId: string; epoch: number }
/** Names the endpoint whose object a request uses. */
export interface MediaEndpointRef extends MediaRoomRef { endpointId: string }

/** Private SFU control only. The workspace relays per-room SRTP offers over authenticated node RPC. */
export interface MediaCascade { role: "origin" | "edge"; group: string }
export interface MediaPipePeer { ip: string; port: number; srtp: MediaSrtpParameters }
export interface MediaPipeTrack {
  endpointId: string; producerHandle: string; transportHandle: string; source: TrackSource;
  kind: "audio" | "video"; rtpParameters: MediaRtpParameters;
}
export interface MediaNode {
  cascade?: MediaCascade;
  protocol: number;
  /** The node, stable across its restarts. */
  nodeId: string;
  /** This start of the node: rooms made under another one are gone. */
  bootId: string;
  engine: { name: string; version: string };
  /** What it carries and the most it takes: a worker is one CPU core and is planned by its consumers (RTC-032, RTC-036). */
  rooms: number;
  consumers: number;
  capacity: { workers: number; consumersPerWorker: number };
  /** Whether it stops an endpoint's media when its lease runs out (R4). A service that does not say so does not. */
  leases?: boolean;
  /** Where browsers reach its media ports, as it announces them, for the deployment's checks (RTC-033, RTC-050). */
  network?: MediaNodeNetwork;
  /**
   * Whether it sends tracks to a recorder (R5; RTC-038), and to which addresses its deployment lets it: addresses and
   * networks as `127.0.0.1` or `10.0.0.0/8`. A service that does not say so makes no exit.
   */
  exits?: { addresses: string[] };
  /**
   * Whether it accepts an agent's voice as an entry (MA3; AGH-120), and from which addresses its deployment lets it.
   * A service that does not say so makes no entry.
   */
  entries?: { addresses: string[] };
}
/**
 * The media ports as browsers are told of them. `addresses`: the announced addresses, or the address bound when none
 * is announced. `ports`: one per worker through a WebRtcServer, or a range with a port per transport.
 */
export interface MediaNodeNetwork {
  /** Local socket binding, distinct from the ICE address announced to clients. */
  listenIp?: string;
  addresses: string[]; protocols: ("udp" | "tcp")[]; ports: { first: number; last: number }; webRtcServer: boolean }
export interface MediaRoom { roomHandle: string; nodeId: string; bootId: string; epoch: number; routerRtpCapabilities: MediaRtpCapabilities }
export interface MediaTransport { transportHandle: string; iceParameters: MediaIceParameters; iceCandidates: MediaIceCandidate[]; dtlsParameters: MediaDtlsParameters }
export interface MediaConsumer { consumerHandle: string; kind: "audio" | "video"; rtpParameters: MediaRtpParameters; paused: true }
/**
 * Where an exit sends one track (R5; RTC-038): an address and the ports the recorder opened for it, assigned by the
 * workspace's scheduler from the recorder's answer and checked against the deployment's allowlist. Never named by a
 * person or a program. `rtcpPort` absent: RTCP goes to `port` with the RTP.
 */
export interface MediaExitTarget { ip: string; port: number; rtcpPort?: number }
/** The crypto suites an exit may negotiate with the receiver. */
export const mediaSrtpSuites = ["AEAD_AES_256_GCM", "AEAD_AES_128_GCM", "AES_CM_128_HMAC_SHA1_80"] as const;
/** One direction of an SRTP exit. The recorder decrypts with the media node’s sender parameters (RTC-038). */
export interface MediaSrtpParameters { cryptoSuite: (typeof mediaSrtpSuites)[number]; keyBase64: string }
/** An exit as made: paused until `exit.resume`, sending what the producer sends, untranscoded (section 7.1). */
export interface MediaExit { exitHandle: string; kind: "audio" | "video"; rtpParameters: MediaRtpParameters; paused: true; sendSrtp?: MediaSrtpParameters }
/**
 * An entry as made (MA3; AGH-120): a plain RTP transport without comedia, connected to the one address the call voice
 * service sends from, and an audio producer on it. The media service accepts packets from that address alone, and
 * across hosts the entry carries SRTP.
 */
export interface MediaEntry {
  entryHandle: string;
  /** The producer made on the entry, which the workspace keeps as it keeps a device's: the call's devices consume it. */
  producerHandle: string;
  kind: "audio";
  /** Where the entry listens: what the sender is told to send to. */
  target: MediaExitTarget;
  /** The media node's own SRTP parameters, for what it sends back (RTCP), when the entry carries SRTP. */
  sendSrtp?: MediaSrtpParameters;
}
export interface MediaEntryRpc {
  "entry.create": {
    request: MediaEndpointRef & { operationId: string; source: MediaExitTarget; kind: "audio"; trackSource: Extract<TrackSource, "microphone">; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters };
    response: MediaEntry;
  };
  /** Closes the entry and its producer. An entry that is already gone is answered `closed: false`. */
  "entry.close": { request: MediaEndpointRef & { entryHandle: string }; response: { closed: boolean } };
}
export const mediaEntryMethods = ["entry.create", "entry.close"] as const satisfies readonly (keyof MediaEntryRpc)[];

/** What the service reports on its own. `sequence` rises by one within a `bootId`. */
export type MediaEvent = { sequence: number; at: number } & (
  /** An object closed without being asked: its transport's connection ended, its producer did, or its endpoint's lease ran out (`lease_expired`). */
  | { type: "object.closed"; workspace: string; callId: string; epoch: number; endpointId: string; kind: "transport" | "producer" | "consumer" | "exit" | "entry"; handle: string; reason: string }
  /** A room is gone with everything in it: its worker died. The workspace places the call again under a new epoch. */
  | { type: "room.lost"; workspace: string; callId: string; epoch: number; reason: string }
);

export interface MediaRpc {
  "pipe.offer": { request: MediaRoomRef; response: MediaPipePeer };
  "pipe.connect": { request: MediaRoomRef & { peer: MediaPipePeer }; response: { connected: true } };
  "pipe.export": { request: MediaRoomRef & { producerHandle: string }; response: MediaPipeTrack };
  "pipe.import": { request: MediaRoomRef & { track: MediaPipeTrack }; response: { ready: true } };
  "pipe.detach": { request: MediaEndpointRef & { transportHandle: string }; response: { closed: number } };
  "node.describe": { request: Record<string, never>; response: MediaNode };
  /** `leaseSeconds`: the room's endpoints have their media only while `lease.renew` keeps renewing it (R4). */
  "room.create": { request: MediaRoomRef & { operationId: string; workspace: string; leaseSeconds?: number }; response: MediaRoom };
  /** Closes the room and everything in it. A room that is not there is answered `closed: false`, not an error. */
  "room.close": { request: MediaRoomRef & { operationId: string }; response: { closed: boolean } };
  /** What became of an operation: `done` with its answer, `failed` with its error, or `unknown` when it never arrived. */
  "operation.get": { request: { operationId: string }; response: { state: "done"; method: MediaRpcMethod; response: unknown } | { state: "failed"; method: MediaRpcMethod; error: MediaRpcErrorBody["error"] } | { state: "unknown" } };
  "transport.create": { request: MediaEndpointRef & { operationId: string; direction: "send" | "recv" }; response: MediaTransport };
  "transport.connect": { request: MediaEndpointRef & { transportHandle: string; dtlsParameters: MediaDtlsParameters }; response: { connected: true } };
  "transport.restartIce": { request: MediaEndpointRef & { transportHandle: string }; response: { iceParameters: MediaIceParameters } };
  /** Closes a transport and what was made on it. Closing answers `closed: false` for an object that is already gone: the caller wanted it gone. */
  "transport.close": { request: MediaEndpointRef & { transportHandle: string }; response: { closed: boolean } };
  "producer.create": { request: MediaEndpointRef & { operationId: string; transportHandle: string; kind: "audio" | "video"; source: TrackSource; rtpParameters: MediaRtpParameters; paused?: boolean }; response: { producerHandle: string } };
  "producer.pause": { request: MediaEndpointRef & { producerHandle: string }; response: { paused: true } };
  "producer.resume": { request: MediaEndpointRef & { producerHandle: string }; response: { paused: false } };
  "producer.close": { request: MediaEndpointRef & { producerHandle: string }; response: { closed: boolean } };
  /** Makes a paused consumer of a producer of the same room, or refuses with `unsupported_codec` (RTC-031). */
  "consumer.create": { request: MediaEndpointRef & { operationId: string; transportHandle: string; producerHandle: string; rtpCapabilities: MediaRtpCapabilities }; response: MediaConsumer };
  "consumer.resume": { request: MediaEndpointRef & { consumerHandle: string }; response: { paused: false } };
  "consumer.close": { request: MediaEndpointRef & { consumerHandle: string }; response: { closed: boolean } };
  /** Closes everything an endpoint has in the room, and answers how many objects that was. */
  "endpoint.close": { request: MediaEndpointRef; response: { closed: number } };
  /** The events after `after` of this `bootId`, waiting up to `waitMs` for the first. Another `bootId` starts from 0. */
  "events.read": { request: { bootId?: string; after: number; waitMs?: number }; response: { bootId: string; events: MediaEvent[] } };
  /**
   * Renews, for `seconds` from now, the lease of each endpoint named, in rooms made with a lease (R4). An endpoint
   * not named is not renewed and loses its media when its lease runs out. `missing`: the rooms named that the service
   * does not hold at that epoch, which the workspace places again.
   */
  "lease.renew": { request: { seconds: number; rooms: MediaLease[] }; response: { renewed: number; missing: MediaRoomRef[] } };
  /**
   * Makes an exit (R5; RTC-038): a plain RTP transport connected to `target`, without comedia, and a paused consumer
   * of the producer on it. `endpointId` is the recorder session the exit belongs to, which `lease.renew` names to keep
   * it going. A target outside the deployment's allowed addresses is `forbidden`; an exit across hosts carries `srtp`.
   */
  "exit.create": { request: MediaEndpointRef & { operationId: string; producerHandle: string; target: MediaExitTarget; srtp?: MediaSrtpParameters }; response: MediaExit };
  /** Starts sending, once the recorder said it is ready to receive; a video exit asks the sender for a key frame. */
  "exit.resume": { request: MediaEndpointRef & { exitHandle: string }; response: { paused: false } };
  "exit.close": { request: MediaEndpointRef & { exitHandle: string }; response: { closed: boolean } };
  /**
   * Makes an entry (MA3; AGH-120): a plain RTP transport without comedia connected to `source`, and an audio producer
   * on it. Belongs to the agent's endpoint, so the lease, epoch and cascade of closing hold for it. A source outside
   * the deployment's allowed addresses is `forbidden`; an entry across hosts carries `srtp`.
   */
  "entry.create": MediaEntryRpc["entry.create"];
  /** Closes the entry and its producer. An entry that is already gone is answered `closed: false`. */
  "entry.close": MediaEntryRpc["entry.close"];
}
/** The endpoints of one room whose media may go on. */
export interface MediaLease extends MediaRoomRef {
  endpoints: string[];
  /**
   * Endpoints the workspace holds for agents (AGH-104), renewed beside `endpoints`: each for at most
   * `CALL_AGENT_BOUNDS.agentMediaLeaseSeconds` (call-agent.ts), whatever `seconds` says and whether or not the room
   * was made with a lease. The service remembers them for as long as the room lives, so one named under `endpoints`
   * later is renewed no longer either: an agent nobody stops any more is gone within the stop's bound (AGH-302).
   */
  agents?: string[];
}
/** The longest lease either side accepts, in seconds. */
export const MEDIA_LEASE_LIMIT = 300;
export type MediaRpcMethod = keyof MediaRpc;
export const mediaRpcMethods = [
  "pipe.offer", "pipe.connect", "pipe.export", "pipe.import", "pipe.detach",
  "node.describe", "room.create", "room.close", "operation.get", "transport.create", "transport.connect", "transport.restartIce", "transport.close",
  "producer.create", "producer.pause", "producer.resume", "producer.close", "consumer.create", "consumer.resume", "consumer.close",
  "endpoint.close", "events.read", "lease.renew", "exit.create", "exit.resume", "exit.close", ...mediaEntryMethods,
] as const satisfies readonly MediaRpcMethod[];

/*
 * The allowlist of exit addresses (RTC-038), read the same way by the workspace, which checks the address a recorder
 * answers before it asks for an exit, and by the media service, which checks it again before it sends. An entry is an
 * IPv4 address, an IPv4 network as `10.0.0.0/8`, or an IPv6 address written in full or with `::`. Host names are not
 * entries: a name can be pointed anywhere after it was allowed.
 */
const ipv4 = (text: string) => {
  const parts = text.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined;
  return parts.reduce((value, part) => value * 256 + Number(part), 0);
};
const ipv6 = (text: string) => {
  if (!/^[0-9a-f:]+$/i.test(text) || (text.match(/::/g)?.length ?? 0) > 1) return undefined;
  const [head, tail] = text.includes("::") ? text.split("::") : [text, undefined];
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : missing < 1) return undefined;
  const groups = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill("0"), ...right];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.map((group) => group.padStart(4, "0").toLowerCase()).join(":");
};
/** Whether one entry of an exit allowlist is well formed. */
export function exitAddressEntry(entry: string): boolean {
  const [address, bits, more] = entry.trim().split("/");
  if (more !== undefined) return false;
  if (ipv4(address) !== undefined) return bits === undefined || (/^\d{1,2}$/.test(bits) && Number(bits) <= 32);
  return bits === undefined && ipv6(address) !== undefined;
}
/** Whether an exit may send to `ip` under these entries. An address that is not an IP address is never allowed. */
export function exitAddressAllowed(ip: string, entries: readonly string[]): boolean {
  const v4 = ipv4(ip), v6 = v4 === undefined ? ipv6(ip) : undefined;
  if (v4 === undefined && v6 === undefined) return false;
  return entries.some((entry) => {
    const [address, bits] = entry.trim().split("/");
    if (v6 !== undefined) return bits === undefined && ipv6(address) === v6;
    const network = ipv4(address);
    if (network === undefined) return false;
    const size = bits === undefined ? 32 : Number(bits);
    if (!Number.isInteger(size) || size < 0 || size > 32) return false;
    // Arithmetic, not bit operators: they work on signed 32-bit numbers, and an address above 127.255.255.255 is not one.
    return Math.floor(v4! / 2 ** (32 - size)) === Math.floor(network / 2 ** (32 - size));
  });
}
/** Where an exit may go when the deployment names nothing: the recorder on the media service's own host. */
export const DEFAULT_EXIT_ADDRESSES = ["127.0.0.1", "::1"] as const;
/** Whether an address is on the host itself, where an exit needs no SRTP (RTC-038: across hosts it does). */
export const loopbackAddress = (ip: string) => exitAddressAllowed(ip, ["127.0.0.0/8", "::1"]);
