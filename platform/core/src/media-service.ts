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
 *   service, publishing and subscribing stop within the lease all the same.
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

export const mediaRpcErrors = ["unauthenticated", "invalid_request", "not_found", "stale_epoch", "conflict", "out_of_order", "unsupported_codec", "capacity", "unavailable"] as const;
export type MediaRpcErrorCode = (typeof mediaRpcErrors)[number];
/** The HTTP status each error is answered with. */
export const mediaRpcStatus: Record<MediaRpcErrorCode, number> = {
  unauthenticated: 401, invalid_request: 400, not_found: 404, stale_epoch: 409, conflict: 409, out_of_order: 409, unsupported_codec: 422, capacity: 503, unavailable: 503,
};
/** `subject` says what a `not_found` did not find: a missing room means the call has to be placed again, a missing object only that it is gone. */
export interface MediaRpcErrorBody { error: { code: MediaRpcErrorCode; message: string; subject?: "room" | "transport" | "producer" | "consumer" } }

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

export interface MediaNode {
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
}
/**
 * The media ports as browsers are told of them. `addresses`: the announced addresses, or the address bound when none
 * is announced. `ports`: one per worker through a WebRtcServer, or a range with a port per transport.
 */
export interface MediaNodeNetwork { addresses: string[]; protocols: ("udp" | "tcp")[]; ports: { first: number; last: number }; webRtcServer: boolean }
export interface MediaRoom { roomHandle: string; nodeId: string; bootId: string; epoch: number; routerRtpCapabilities: MediaRtpCapabilities }
export interface MediaTransport { transportHandle: string; iceParameters: MediaIceParameters; iceCandidates: MediaIceCandidate[]; dtlsParameters: MediaDtlsParameters }
export interface MediaConsumer { consumerHandle: string; kind: "audio" | "video"; rtpParameters: MediaRtpParameters; paused: true }

/** What the service reports on its own. `sequence` rises by one within a `bootId`. */
export type MediaEvent = { sequence: number; at: number } & (
  /** An object closed without being asked: its transport's connection ended, its producer did, or its endpoint's lease ran out (`lease_expired`). */
  | { type: "object.closed"; workspace: string; callId: string; epoch: number; endpointId: string; kind: "transport" | "producer" | "consumer"; handle: string; reason: string }
  /** A room is gone with everything in it: its worker died. The workspace places the call again under a new epoch. */
  | { type: "room.lost"; workspace: string; callId: string; epoch: number; reason: string }
);

export interface MediaRpc {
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
}
/** The endpoints of one room whose media may go on. */
export interface MediaLease extends MediaRoomRef { endpoints: string[] }
/** The longest lease either side accepts, in seconds. */
export const MEDIA_LEASE_LIMIT = 300;
export type MediaRpcMethod = keyof MediaRpc;
export const mediaRpcMethods = [
  "node.describe", "room.create", "room.close", "operation.get", "transport.create", "transport.connect", "transport.restartIce", "transport.close",
  "producer.create", "producer.pause", "producer.resume", "producer.close", "consumer.create", "consumer.resume", "consumer.close",
  "endpoint.close", "events.read", "lease.renew",
] as const satisfies readonly MediaRpcMethod[];
