import { API } from "./api.ts";
import { trackSources, type CallSnapshot, type IceServer, type ProducerView, type TrackSource } from "./call.ts";
import type { JsonSchema } from "./capability.ts";
import type { ErrorCode } from "./errors.ts";
import type { MediaDtlsParameters, MediaIceCandidate, MediaIceParameters, MediaRtpCapabilities, MediaRtpParameters } from "./media-service.ts";

/*
 * Call signaling (R3; docs/requirements-rtc-meet.md, RTC-029, RTC-030, RTC-034, sections 6.1 and 6.2): what an
 * endpoint that joined a call and the workspace say to each other while its media is set up, on one WebSocket. It
 * is the workspace's own protocol, published and versioned with the other client protocols (decision 0013): within
 * a version methods, events and fields are only added, and anything else is a new version served beside the old.
 *
 * - Joining a call (`rtc.call.join`, `rtc.call.answer`, `meet.session.join`) answers the endpoint, a join grant and
 *   this route. The client opens the route with the session cookie of the workspace's own page or an app's bearer
 *   token, offering `SIGNALING_PROTOCOL`. The connection is bound to that subject when it is accepted, and no
 *   message changes it. Every refusal comes after the upgrade, as a response or an `error`, because a browser cannot
 *   read why an upgrade was refused.
 * - The first request is `session.open` with the grant. A grant sets up one session, once. A later session of the
 *   same endpoint ends the earlier one (RTC-034): the endpoint's connection epoch decides which one may act.
 * - Every request carries the protocol version, a `requestId` (unique in the connection: a repeated one is answered
 *   with the first answer and does nothing twice), an `operationId` (the key of the act itself: a request sent again
 *   after a reconnection with the same `operationId` answers the object the first one made), the call, the endpoint
 *   and the media epoch the client believes is current. A request under an older epoch is refused as `stale_epoch`,
 *   and the client asks `session.sync`.
 * - Media is negotiated in the order it needs (RTC-030): the session, then the transports, then a transport's
 *   connection, then producers on a connected sending transport and consumers on the receiving one. A consumer is
 *   made paused and forwards only after `consumer.resume`, which the client sends once it can receive. A request
 *   out of that order is refused as `out_of_order` and changes nothing.
 * - The server sends `event` messages, each with the call's media version after it. A client that sees a gap, or
 *   reconnects, asks `session.sync` with the last version it applied and is answered what changed since, or the
 *   whole snapshot when that cannot be said.
 * - Ids on this channel are the workspace's own. A media engine's handles never appear (RTC-015).
 *
 * Ending a call, invitations, host controls and artifacts are capabilities, not methods here, and none of these
 * methods is offered to programs over MCP: capturing a device is the person's own act on their own client.
 */

/** GET, upgraded to a WebSocket: a call's signaling. */
export const SIGNALING_ROUTE = `${API}/rtc/signaling`;
/** The version of the messages below, as the WebSocket subprotocol and as `version` in every message. */
export const SIGNALING_VERSION = 1;
export const SIGNALING_PROTOCOL = "open-workspace.rtc.v1";
/** In server preference order. A client that offers v1 alone keeps its original wire contract. */
export const signalingProtocols = [
  { version: 2, protocol: "open-workspace.rtc.v2" },
  { version: SIGNALING_VERSION, protocol: SIGNALING_PROTOCOL },
] as const;
export type SignalingVersion = (typeof signalingProtocols)[number]["version"];
export const signalingVersionOf = (protocol: string | undefined): SignalingVersion => signalingProtocols.find(entry => entry.protocol === protocol)?.version ?? SIGNALING_VERSION;

/**
 * What one connection may send. A message of more than `messageBytes` ends the connection (close code 1009). The
 * rate is a token bucket: `burst` requests at once, refilled at `perSecond`; a request beyond it is refused as
 * `rate_limited` and changes nothing. A join in a call of sixteen sends about sixty requests at once (two
 * transports, three producers, twenty-four consumers and their resumes), which the burst covers. Administrators
 * change both (`rtc.signalingBurst`, `rtc.signalingPerSecond`).
 */
export const SIGNALING_LIMITS = { messageBytes: 64 * 1024, burst: 120, perSecond: 20, idBytes: 64, openSeconds: 10, answers: 256 } as const;

export const signalingMethods = [
  "session.open", "session.sync", "session.leave",
  "transport.create", "transport.connect", "transport.restartIce",
  "producer.create", "producer.pause", "producer.resume", "producer.close",
  "consumer.create", "consumer.resume", "consumer.close",
] as const;
export type SignalingMethod = (typeof signalingMethods)[number];

/**
 * Why a request was refused, beside the standard code (errors.ts). `stale_epoch`: the media was placed again; sync.
 * `stale_session`: a newer session of the endpoint took over; this connection ends. `out_of_order`: the request needs
 * a step that has not happened. `unsupported_codec`: the receiver cannot use what the producer sends, and nothing
 * transcodes (RTC-031). `limit`: the endpoint has as many of these as a call allows. `stopped`: a host stopped this
 * source and the call's rules do not let the participant turn it on again.
 */
export const signalingRefusals = [
  "invalid_message", "unsupported_version", "unknown_method", "stale_epoch", "stale_session", "out_of_order",
  "unsupported_codec", "limit", "stopped", "media_unavailable",
] as const;
export type SignalingRefusal = (typeof signalingRefusals)[number];

export interface SignalingError { code: ErrorCode; reason?: SignalingRefusal; message: string; retryable?: boolean }

/** Client to server. */
export interface SignalingRequest<Method extends SignalingMethod = SignalingMethod> {
  version: SignalingVersion;
  requestId: string;
  operationId: string;
  callId: string;
  endpointId: string;
  mediaEpoch: number;
  method: Method;
  payload: SignalingPayloads[Method]["request"];
}
/** Server to client: the answer to the request with this `requestId`: a result, or an error. */
export interface SignalingResponse<Method extends SignalingMethod = SignalingMethod> {
  version: SignalingVersion;
  requestId: string;
  operationId?: string;
  callId?: string;
  endpointId?: string;
  mediaEpoch?: number;
  method?: Method;
  result?: SignalingPayloads[Method]["result"];
  error?: SignalingError;
}

/** What changed in a call's media, as the others in it see it. */
export type SignalingChange =
  | { type: "producer.added"; producer: ProducerView }
  | { type: "producer.changed"; producer: ProducerView }
  /** `reason`: `closed` by its owner, `left` with its endpoint, `stopped` by a host, `handover`, `transport`, `epoch`. */
  | { type: "producer.removed"; producer: string; reason: string }
  /** One of the endpoint's own transports ended without its asking: its connection was lost. It makes another. */
  | { type: "transport.closed"; transport: string; reason: string }
  /** One of the receiver's own consumers ended, with the producer it consumed. */
  | { type: "consumer.closed"; consumer: string; producer: string; reason: string }
  /** The media was placed again (RTC-019, RTC-020): every object of the older epoch is gone, and the client negotiates again. */
  | { type: "media.epoch"; mediaEpoch: number; reason: string }
  /** The call's rules, people or state changed: read `rtc.call.get` again. */
  | { type: "call.changed" };

/** Server to client: changes, in order. `mediaVersion` is the call's media version after them. */
export interface SignalingEvent { version: SignalingVersion; event: "changes"; callId: string; mediaEpoch: number; mediaVersion: number; changes: SignalingChange[] }
/** Server to client: the session is over, with why. The server closes the connection after it. */
export interface SignalingClosed { version: SignalingVersion; event: "closed"; error: SignalingError }
export type SignalingServerMessage = SignalingResponse | SignalingEvent | SignalingClosed;

/** One's own media objects, as the server holds them: what a client that reconnected compares its own with (RTC-034). */
export interface OwnMedia {
  transports: { id: string; direction: "send" | "recv"; connected: boolean }[];
  producers: { id: string; transport: string; source: TrackSource; paused: boolean }[];
  consumers: { id: string; transport: string; producer: string; paused: boolean }[];
}
/** What a session is opened with and resumed from: the call, its tracks, one's own objects and what the router speaks. */
export interface SignalingSnapshot {
  call: CallSnapshot["call"];
  you: CallSnapshot["you"];
  producers: ProducerView[];
  own: OwnMedia;
  mediaEpoch: number;
  mediaVersion: number;
  /** The codecs and extensions of the call's router, for the client's media device (RTC-030). */
  routerRtpCapabilities: MediaRtpCapabilities;
  /** The codecs a call carries, by the published support matrix (RTC-031, RTC-053). */
  codecs: { audio: string[]; video: string[] };
}
export interface TransportDescription { id: string; direction: "send" | "recv"; iceParameters: MediaIceParameters; iceCandidates: MediaIceCandidate[]; dtlsParameters: MediaDtlsParameters }
export interface ConsumerDescription { id: string; producer: string; participant: string; endpoint: string; source: TrackSource; kind: "audio" | "video"; rtpParameters: MediaRtpParameters; paused: true }

export interface SignalingPayloads {
  /**
   * Opens the session with the join grant. `resume`: the client kept its media objects through a lost connection and
   * says so; without it the server closes what the endpoint had, as a page that was loaded again has nothing left.
   */
  "session.open": { request: { grant: string; resume?: boolean }; result: SignalingSnapshot & { /** Explicitly acknowledged by a v2 server. */ signalingVersion?: 2 } };
  /** Without `since`, or when it is too old: the snapshot. With it: what changed after that media version. */
  "session.sync": { request: { since?: number }; result: { snapshot?: SignalingSnapshot; changes?: SignalingChange[]; mediaEpoch: number; mediaVersion: number } };
  /** Closes the endpoint's media and ends the session. Leaving the call itself is `rtc.call.leave`. */
  "session.leave": { request: Record<string, never>; result: { left: true } };
  /** One sending and one receiving transport per endpoint. The receiving one states what the device can receive. */
  "transport.create": { request: { direction: "send" | "recv"; rtpCapabilities?: MediaRtpCapabilities }; result: { transport: TransportDescription } };
  "transport.connect": { request: { transport: string; dtlsParameters: MediaDtlsParameters }; result: { connected: true } };
  /**
   * Restarts ICE on one's own transport, as when the device's network changed (R4; RTC-034): the server's new ICE
   * parameters, and the STUN and TURN servers with credentials made now, so that a call longer than a credential's
   * lifetime still reaches a relay.
   */
  "transport.restartIce": { request: { transport: string }; result: { iceParameters: MediaIceParameters; iceServers?: IceServer[] } };
  /** Publishes a track on the connected sending transport. Each source is checked as its own action (RTC-021). */
  "producer.create": { request: { transport: string; source: TrackSource; rtpParameters: MediaRtpParameters; paused?: boolean }; result: { producer: string } };
  "producer.pause": { request: { producer: string }; result: { paused: true } };
  "producer.resume": { request: { producer: string }; result: { paused: false } };
  "producer.close": { request: { producer: string }; result: { closed: true } };
  /** Subscribes to another endpoint's track of this call, paused. */
  "consumer.create": { request: { transport: string; producer: string }; result: { consumer: ConsumerDescription } };
  "consumer.resume": { request: { consumer: string }; result: { paused: false } };
  "consumer.close": { request: { consumer: string }; result: { closed: true } };
}

const id = { type: "string", minLength: 1, maxLength: SIGNALING_LIMITS.idBytes, pattern: "^[A-Za-z0-9._:-]+$" } as const;
const none = { type: "object", additionalProperties: false, properties: {} } as const;
const open = { type: "object", additionalProperties: true } as const;
const one = (key: string) => ({ type: "object", required: [key], additionalProperties: false, properties: { [key]: id } }) as const;

/** The envelope of every request, as JSON Schema. The payload is checked by its method's schema. */
export const signalingEnvelopeSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["version", "requestId", "operationId", "callId", "endpointId", "mediaEpoch", "method", "payload"],
  properties: {
    version: { type: "integer" }, requestId: id, operationId: id, callId: id, endpointId: id,
    mediaEpoch: { type: "integer", minimum: 0 }, method: { type: "string", minLength: 1, maxLength: 64 }, payload: { type: "object" },
  },
};
/** What each method takes, as JSON Schema. RTP, ICE and DTLS parameters are the media engine's to check. */
export const signalingPayloadSchemas: Record<SignalingMethod, JsonSchema> = {
  "session.open": { type: "object", required: ["grant"], additionalProperties: false, properties: { grant: { type: "string", minLength: 1, maxLength: 8192 }, resume: { type: "boolean" } } },
  "session.sync": { type: "object", additionalProperties: false, properties: { since: { type: "integer", minimum: 0 } } },
  "session.leave": none,
  "transport.create": { type: "object", required: ["direction"], additionalProperties: false, properties: { direction: { enum: ["send", "recv"] }, rtpCapabilities: open } },
  "transport.connect": { type: "object", required: ["transport", "dtlsParameters"], additionalProperties: false, properties: { transport: id, dtlsParameters: open } },
  "transport.restartIce": one("transport"),
  "producer.create": {
    type: "object", required: ["transport", "source", "rtpParameters"], additionalProperties: false,
    properties: { transport: id, source: { enum: [...trackSources] }, rtpParameters: open, paused: { type: "boolean" } },
  },
  "producer.pause": one("producer"), "producer.resume": one("producer"), "producer.close": one("producer"),
  "consumer.create": { type: "object", required: ["transport", "producer"], additionalProperties: false, properties: { transport: id, producer: id } },
  "consumer.resume": one("consumer"), "consumer.close": one("consumer"),
};

/**
 * The published support matrix of codecs (RTC-031, RTC-053): what a call's router speaks, and nothing else. Audio is
 * Opus. Video is VP8 and H.264 constrained baseline, the pair Chrome, Edge, Firefox and Safari on macOS and iOS all
 * send and receive (WebRTC's mandatory video codecs, RFC 7742, section 5). Nothing transcodes: a receiver that has
 * none of a producer's codecs is told `unsupported_codec`, and the page says so.
 */
export const CALL_CODECS = { audio: ["audio/opus"], video: ["video/VP8", "video/H264"] } as const;

/** Which of a call's codecs a device's capabilities name, by kind, in lower case: what it can take part with. */
export function supportedCodecs(capabilities: MediaRtpCapabilities | undefined) {
  const named = new Set((capabilities?.codecs ?? []).map((codec) => String(codec.mimeType ?? "").toLowerCase()));
  const pick = (list: readonly string[]) => list.filter((mime) => named.has(mime.toLowerCase()));
  return { audio: pick(CALL_CODECS.audio), video: pick(CALL_CODECS.video) };
}
