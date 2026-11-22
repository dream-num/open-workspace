import { API } from "./api.ts";
import { errorCodes, type ErrorCode } from "./errors.ts";

/*
 * Calls (R1; docs/requirements-rtc-meet.md, sections 4 to 6). What Chat, Meet, the RTC module, the recording,
 * transcription and minutes modules, the page and the native apps say to each other about a call, written once.
 * The core holds the shapes, the state machines, the actions and who may do them, the join grant and the signaling
 * protocol; the RTC module runs calls, enforces the rules down to the media, and keeps the state (RTC-004).
 *
 * - A `CallSession` is one running call. Its origin is the business object it was started from: a meeting of Meet, a
 *   conversation of Chat, a direct call from Meet's Calls. A meeting held three times has three calls (RTC-009).
 * - A participant is a subject admitted to a call; an endpoint is one of their devices or tabs; a track is a source of
 *   media on an endpoint (RTC-016). Business ids never name an in-process media object (RTC-015).
 * - Invitations, admission, endpoints and the call each have a state machine of their own (RTC-017): an invitation
 *   that is declined does not end the call, and `active` means someone joined, not that every track works.
 * - Every action is checked on its own (RTC-021, section 5.1): joining, admitting, removing, ending, publishing each
 *   kind of media, subscribing, and each act on a recording, a transcript or the minutes.
 */

/** The resource type of a call, as authorization and the live channel know it. */
export const CALL_RESOURCE = "rtc.call";
/** A call's waiting room: who asks to be let in, which only those who may admit read. */
export const LOBBY_RESOURCE = "rtc.lobby";

/** What a call was started from, by the module that owns it: `meet.meeting`, `meet.call`, `chat.conversation`. */
export interface CallOrigin { type: string; id: string }

/** A call between two people, among several who were rung, or a meeting people join by its link. */
export const callModes = ["direct", "group", "meeting"] as const;
export type CallMode = (typeof callModes)[number];

/** A state machine: from each state, the states it may move to. A state with none is an end. */
export type Transitions<State extends string> = Record<State, readonly State[]>;
export const mayMove = <State extends string>(table: Transitions<State>, from: State, to: State) => table[from].includes(to);
export const isEnd = <State extends string>(table: Transitions<State>, state: State) => table[state].length === 0;

/**
 * Where a call stands (RTC-017). `provisioning`: made, its media not placed yet. `ringing`: people are being rung and
 * nobody but the caller has joined. `active`: at least one valid endpoint joined. `recovering`: its media is being
 * placed again after a node or a worker was lost (RTC-020). `ending` and `ended`; `failed` when it could not go on.
 */
export const callStates = ["provisioning", "ringing", "active", "recovering", "ending", "ended", "failed"] as const;
export type CallState = (typeof callStates)[number];
export const callTransitions: Transitions<CallState> = {
  provisioning: ["ringing", "active", "ending", "ended", "failed"],
  ringing: ["active", "ending", "ended", "failed"],
  active: ["recovering", "ending", "ended", "failed"],
  recovering: ["active", "ending", "ended", "failed"],
  ending: ["ended", "failed"],
  ended: [],
  failed: [],
};
/** Whether a call is over, whichever way it ended. */
export const callOver = (state: CallState) => state === "ended" || state === "failed" || state === "ending";

/** An invitation to a call is answered, cancelled by the caller, or expires; the call goes on either way (RTC-007). */
export const invitationStates = ["offered", "accepted", "declined", "expired", "cancelled"] as const;
export type InvitationState = (typeof invitationStates)[number];
export const invitationTransitions: Transitions<InvitationState> = {
  offered: ["accepted", "declined", "expired", "cancelled"],
  accepted: [], declined: [], expired: [], cancelled: [],
};

/**
 * Where a participant stands in a call (RTC-022). `invited`: rung, not answered. `waiting`: asked to be let in, in the
 * waiting room. `admitted`: may join with an endpoint. `denied`, `removed` and `left` may ask, or join, again.
 */
export const admissionStates = ["invited", "waiting", "admitted", "denied", "removed", "left"] as const;
export type AdmissionState = (typeof admissionStates)[number];
export const admissionTransitions: Transitions<AdmissionState> = {
  invited: ["waiting", "admitted", "denied", "left"],
  waiting: ["admitted", "denied", "left"],
  admitted: ["removed", "left"],
  denied: ["waiting", "admitted"],
  removed: ["waiting"],
  left: ["waiting", "admitted"],
};

/**
 * Who someone is in a call. The host started it or holds the meeting; a co-host was made one; a guest is a guest of
 * the organization. The role in effect comes from the origin's rules (RTC-022), never from the client.
 */
export const participantRoles = ["host", "cohost", "participant", "guest"] as const;
export type ParticipantRole = (typeof participantRoles)[number];
export const hosts = (role: ParticipantRole | undefined) => role === "host" || role === "cohost";

/** An endpoint's connection (RTC-017): joining until its signaling session opens, then connected or reconnecting. */
export const endpointStates = ["joining", "connected", "reconnecting", "left"] as const;
export type EndpointState = (typeof endpointStates)[number];
export const endpointTransitions: Transitions<EndpointState> = {
  joining: ["connected", "left"],
  connected: ["reconnecting", "left"],
  reconnecting: ["connected", "left"],
  left: [],
};
/** The client an endpoint runs in: the page, the page on a phone, or a native app (RTC-055). */
export const clientKinds = ["page", "phone-page", "ios", "android"] as const;
export type ClientKind = (typeof clientKinds)[number];
/**
 * `publish` holds the account's publishing seat; `listen` only receives, as a second device does (RTC-013). Taking the
 * seat from another device of the same account is a hand-over, which the join asks for explicitly.
 */
export const endpointModes = ["publish", "listen"] as const;
export type EndpointMode = (typeof endpointModes)[number];

/** A track's source. Camera and screen are separate, and a screen never poses as a camera (RTC-011). */
export const trackSources = ["microphone", "camera", "screen", "screen-audio"] as const;
export type TrackSource = (typeof trackSources)[number];
export const kindOfSource = (source: TrackSource): "audio" | "video" => source === "microphone" || source === "screen-audio" ? "audio" : "video";

/*
 * Actions (RTC-021, section 5.1). Each is checked on its own: hanging up is not ending for everyone, recording does
 * not include downloading, and publishing audio, video and a screen are three acts.
 */
export const callActions = [
  "call.join", "call.invite", "call.admit", "call.remove", "call.end", "call.lock", "call.restrict", "call.mute",
  "media.publishAudio", "media.publishVideo", "media.publishScreen", "media.subscribe",
] as const;
export type CallAction = (typeof callActions)[number];

/** Who may publish each kind of media: everyone admitted, or only the hosts (RTC-012). */
export type PublishRule = "everyone" | "hosts";
/**
 * A call's rules, which its hosts change while it runs. `locked`: nobody who is not admitted yet comes in without a
 * host letting them. `endsWithStarter`: a group call ends when its starter leaves, or goes on (RTC-008).
 */
export interface CallPolicy {
  locked: boolean;
  publish: { audio: PublishRule; video: PublishRule; screen: PublishRule };
  endsWithStarter: boolean;
}
export const defaultCallPolicy: CallPolicy = { locked: false, publish: { audio: "everyone", video: "everyone", screen: "everyone" }, endsWithStarter: false };

const publishAction: Record<TrackSource, CallAction> = {
  microphone: "media.publishAudio", "screen-audio": "media.publishScreen", camera: "media.publishVideo", screen: "media.publishScreen",
};
export const actionOfSource = (source: TrackSource) => publishAction[source];

/**
 * Whether a role may do an action in a call under its rules. Hosts and co-hosts run the call; a guest neither invites
 * nor manages; publishing follows the call's rules for each kind. Admission itself is the origin's (RTC-022).
 */
export function callAllows(role: ParticipantRole, action: CallAction, policy: CallPolicy = defaultCallPolicy): boolean {
  if (hosts(role)) return true;
  switch (action) {
    case "call.join":
    case "media.subscribe":
      return true;
    case "call.invite":
      return role === "participant";
    case "media.publishAudio": return policy.publish.audio === "everyone";
    case "media.publishVideo": return policy.publish.video === "everyone";
    case "media.publishScreen": return policy.publish.screen === "everyone";
    default:
      return false;
  }
}
/** The actions a role has in a call, as a join grant carries them. */
export const actionsOf = (role: ParticipantRole, policy: CallPolicy = defaultCallPolicy) => callActions.filter((action) => callAllows(role, action, policy));

/*
 * The artifacts of a call (RTC-027, section 5.1): recordings, transcripts and minutes are authorized each on its own.
 * Being a host, an administrator, a member of the group or the one who started a recording gives no access to every
 * private artifact: an artifact has an owner and explicit grants, and nothing else reaches it.
 */
export const recordingActions = ["recording.start", "recording.stop", "recording.read", "recording.export", "recording.share"] as const;
export const transcriptActions = ["transcript.create", "transcript.read", "transcript.edit", "transcript.export"] as const;
export const minutesActions = ["minutes.generate", "minutes.read", "minutes.edit", "minutes.share"] as const;
export type ArtifactAction = (typeof recordingActions)[number] | (typeof transcriptActions)[number] | (typeof minutesActions)[number];

/** A role on one artifact. A viewer reads; an editor also exports and makes what is derived from it; a manager shares. */
export const artifactRoles = ["viewer", "editor", "manager"] as const;
export type ArtifactRole = (typeof artifactRoles)[number];
export interface ArtifactGrant { user: string; role: ArtifactRole; grantedBy: string; grantedAt: number }
/** Who has an artifact: its owner, who manages it, and whom it was shared with. */
export interface ArtifactAccess { owner: string; grants: ArtifactGrant[] }

const neededRole: Record<ArtifactAction, ArtifactRole | "call"> = {
  // Starting and stopping are acts on the call, decided by its role there (artifactAllows does not answer them).
  "recording.start": "call", "recording.stop": "call",
  "recording.read": "viewer", "recording.export": "editor", "recording.share": "manager",
  "transcript.create": "editor", "transcript.read": "viewer", "transcript.edit": "editor", "transcript.export": "editor",
  "minutes.generate": "editor", "minutes.read": "viewer", "minutes.edit": "editor", "minutes.share": "manager",
};
/** The role a person has on an artifact: its owner manages it; anyone else has what they were granted, or nothing. */
export function artifactRole(access: ArtifactAccess, user: string): ArtifactRole | undefined {
  if (access.owner === user) return "manager";
  return access.grants.filter((grant) => grant.user === user)
    .reduce<ArtifactRole | undefined>((best, grant) => !best || artifactRoles.indexOf(grant.role) > artifactRoles.indexOf(best) ? grant.role : best, undefined);
}
/** Whether a person may do an action on an artifact. Organization roles and call roles are not asked (RTC-027). */
export function artifactAllows(access: ArtifactAccess, user: string, action: ArtifactAction): boolean {
  const needed = neededRole[action];
  if (needed === "call") return false;
  const role = artifactRole(access, user);
  return role !== undefined && artifactRoles.indexOf(role) >= artifactRoles.indexOf(needed);
}
/** Starting and stopping a recording is a host's act in the call, where the organization lets anyone record at all. */
export const mayRecord = (role: ParticipantRole | undefined, allowed: boolean) => allowed && hosts(role);

/**
 * How the origin's rules answer someone who asks to join (RTC-022): let in with a role, wait to be let in, or refused.
 * Chat's conversations and Meet's meetings both answer this, and say where the answer came from.
 */
export interface AdmissionDecision {
  outcome: "admit" | "wait" | "deny";
  role: ParticipantRole;
  /** In words, for the person and the audit: "Invited to the meeting", "Guests ask to join". */
  reason: string;
  /** The rule the answer came from: `meeting.host`, `meeting.access.trusted`, `conversation.member`. */
  source: string;
}

/** A call as a participant or an invitee sees it. */
export interface CallView {
  id: string;
  workspace: string;
  origin: CallOrigin;
  mode: CallMode;
  state: CallState;
  title?: string;
  createdBy: string;
  createdAt: number;
  /** When the first endpoint joined, by the server's clock (RTC-014). */
  startedAt?: number;
  endedAt?: number;
  policy: CallPolicy;
  /** The policy's version: raised by every change of the rules, and named by each join grant. */
  policyRevision: number;
  /** The call's version: raised by every change a client shows. */
  revision: number;
  /** The media's generation: raised whenever the media is placed again (RTC-019). */
  mediaEpoch: number;
}

export interface EndpointView {
  id: string;
  clientKind: ClientKind;
  mode: EndpointMode;
  state: EndpointState;
}

/** A participant as the others in the call see them. */
export interface ParticipantView {
  id: string;
  user: { id: string; name: string; picture?: string };
  role: ParticipantRole;
  admission: AdmissionState;
  endpoints: EndpointView[];
  /** A raised hand, with when it was raised. */
  hand?: number;
  /** What a host stopped: the participant turns it on again themselves, if the rules let them (RTC-012). */
  stopped: { audio: boolean; video: boolean; screen: boolean };
  joinedAt?: number;
}

export interface InvitationView {
  call: string;
  invitee: { id: string; name: string };
  invitedBy: string;
  state: InvitationState;
  offeredAt: number;
  expiresAt: number;
  answeredAt?: number;
  /** The endpoint that answered, which took the publishing seat (RTC-013). */
  answeredEndpoint?: string;
}

/** A track another endpoint publishes, which a participant may subscribe to. */
export interface ProducerView {
  id: string;
  participant: string;
  endpoint: string;
  source: TrackSource;
  kind: "audio" | "video";
  paused: boolean;
}

/** What a client draws a call from, and resumes from after a reconnection (RTC-029, RTC-034). */
export interface CallSnapshot {
  call: CallView;
  participants: ParticipantView[];
  invitations: InvitationView[];
  producers: ProducerView[];
  you: { participant: string; endpoint?: string; role: ParticipantRole; actions: CallAction[] };
}

/** What joining answers: either the way in, or why one waits or may not. */
export interface JoinAnswer {
  admission: AdmissionDecision;
  call: CallView;
  participant: string;
  /** Present once admitted. */
  endpoint?: string;
  grant?: string;
  /** Where the client opens its signaling session, under the organization's own address (section 6.2). */
  signaling?: string;
  /** STUN and TURN servers, with credentials that expire (RTC-033). Empty where none are set. */
  iceServers?: IceServer[];
  /** Whether media can be set up now, and why not: no media service configured, or out of reach (RTC-059). */
  media: { state: "ready" | "not_configured" | "unavailable"; reason?: string };
}

/** A server the browser's ICE agent uses, as `RTCIceServer` takes it. */
export interface IceServer { urls: string[]; username?: string; credential?: string }

/*
 * The join grant (RTC-023): the workspace's own short-lived credential for setting up one signaling session, bound to
 * an organization, a call, a participant, an endpoint and the policy it was made under. It is signed by the server
 * and used once; a grant that expired or was used sets up nothing.
 */
export const JOIN_GRANT_AUDIENCE = "rtc.signaling";
export interface JoinGrantClaims {
  v: 1;
  aud: typeof JOIN_GRANT_AUDIENCE;
  /** The organization. */
  org: string;
  call: string;
  participant: string;
  endpoint: string;
  /** The person, as the session that asked for it says. */
  sub: string;
  actions: CallAction[];
  /** Seconds since 1970. */
  iat: number;
  exp: number;
  /** A random id: each grant is used once. */
  jti: string;
  /** The call's policy revision it was made under. */
  policy: number;
}

/*
 * The signaling protocol (RTC-029, section 6.1): a WebSocket per endpoint, published and versioned with the other
 * client protocols (decision 0013). Within a version messages and fields are only added; a client ignores what it
 * does not know, and the server refuses a method it does not know with a stated error, never a guess (RAT-32).
 *
 * - The client opens `SIGNALING_ROUTE` with its session (cookie or bearer token) and sends `session.open` with the
 *   join grant. The connection is then bound to that participant and endpoint, and no message changes it.
 * - Every request carries the version, a request id, the call, the endpoint and the media epoch it acts in; one that
 *   creates something carries an operation id, so that sending it again answers what the first did (RTC-018).
 * - The server answers each request once, and sends notices: changes of the participants, tracks added and closed,
 *   a new media epoch, the call ending. A client that missed some asks `session.sync` for the snapshot.
 * - Sizes and rates are limited; past them, a request is refused, and a client that keeps on is disconnected.
 */
export const SIGNALING_ROUTE = `${API}/rtc/signaling`;
export const SIGNALING_PROTOCOL = "open-workspace.rtc.v1";
export const SIGNALING_VERSION = 1;
/** The versions this side speaks. A message of another is refused with `unsupported`. */
export const SIGNALING_VERSIONS: readonly number[] = [1];
export const SIGNALING_LIMITS = { bytes: 64 * 1024, perSecond: 40, burst: 80 } as const;

export const signalingMethods = [
  "session.open", "session.sync", "transport.create", "transport.connect", "transport.restartIce",
  "producer.create", "producer.pause", "producer.resume", "producer.close",
  "consumer.create", "consumer.resume", "consumer.pause", "consumer.close", "endpoint.leave",
] as const;
export type SignalingMethod = (typeof signalingMethods)[number];
/** The methods that make something and so carry an operation id. */
export const creatingMethods: readonly SignalingMethod[] = ["transport.create", "producer.create", "consumer.create"];

export interface SignalingRequest {
  version: number;
  requestId: string;
  operationId?: string;
  callId: string;
  endpointId: string;
  mediaEpoch: number;
  method: SignalingMethod;
  payload: Record<string, unknown>;
}
export type SignalingReply =
  | { version: number; requestId: string; ok: true; result: unknown }
  | { version: number; requestId: string; ok: false; error: { code: SignalingErrorCode; message: string } };
/** The notices the server sends without being asked. */
export const signalingNotices = [
  "call.changed", "participant.changed", "producer.added", "producer.closed", "producer.paused", "producer.resumed",
  "consumer.closed", "media.rebuild", "endpoint.closed", "call.ended", "stopped",
] as const;
export type SignalingNoticeName = (typeof signalingNotices)[number];
export interface SignalingNotice { version: number; notice: SignalingNoticeName; callId: string; mediaEpoch: number; revision: number; payload: Record<string, unknown> }

/** The workspace's error codes, and those of signaling alone: a stale media epoch, and too many requests. */
export const signalingErrorCodes = [...errorCodes, "stale_epoch", "too_many"] as const;
export type SignalingErrorCode = ErrorCode | "stale_epoch" | "too_many";

/** Reads a request a client sent: the request, or what is wrong with it in words. Written out, as live.ts reads its own. */
export function readSignalingRequest(text: string): { request: SignalingRequest } | { problem: string; code: SignalingErrorCode; requestId?: string } {
  if (text.length > SIGNALING_LIMITS.bytes) return { problem: `A message holds at most ${SIGNALING_LIMITS.bytes} bytes.`, code: "invalid_input" };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { problem: "A message is a JSON object.", code: "invalid_input" }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "A message is a JSON object.", code: "invalid_input" };
  const { version, requestId, operationId, callId, endpointId, mediaEpoch, method, payload, ...rest } = value as Record<string, unknown>;
  const id = typeof requestId === "string" && requestId.length > 0 && requestId.length <= 64 ? requestId : undefined;
  if (!id) return { problem: "`requestId` names the request, in at most 64 characters.", code: "invalid_input" };
  if (typeof version !== "number" || !SIGNALING_VERSIONS.includes(version)) {
    return { problem: `This server speaks signaling version ${SIGNALING_VERSIONS.join(", ")}.`, code: "unsupported", requestId: id };
  }
  const unknown = Object.keys(rest);
  if (unknown.length) return { problem: `A request has no ${unknown.join(", ")}.`, code: "invalid_input", requestId: id };
  if (typeof method !== "string" || !(signalingMethods as readonly string[]).includes(method)) {
    return { problem: `${JSON.stringify(method)} is not a method of signaling version ${version}.`, code: "unsupported", requestId: id };
  }
  if (typeof callId !== "string" || !callId || callId.length > 64) return { problem: "`callId` names the call.", code: "invalid_input", requestId: id };
  if (typeof endpointId !== "string" || !endpointId || endpointId.length > 64) return { problem: "`endpointId` names the endpoint.", code: "invalid_input", requestId: id };
  if (typeof mediaEpoch !== "number" || !Number.isSafeInteger(mediaEpoch) || mediaEpoch < 0) return { problem: "`mediaEpoch` is a whole number.", code: "invalid_input", requestId: id };
  if (operationId !== undefined && (typeof operationId !== "string" || !operationId || operationId.length > 64)) {
    return { problem: "`operationId` names the operation, in at most 64 characters.", code: "invalid_input", requestId: id };
  }
  if (creatingMethods.includes(method as SignalingMethod) && operationId === undefined) {
    return { problem: `${method} makes something, so it carries an operationId.`, code: "invalid_input", requestId: id };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { problem: "`payload` is an object.", code: "invalid_input", requestId: id };
  return {
    request: {
      version, requestId: id, ...(operationId === undefined ? {} : { operationId: operationId as string }), callId, endpointId, mediaEpoch,
      method: method as SignalingMethod, payload: payload as Record<string, unknown>,
    },
  };
}

/*
 * The defaults of section 9.1 of the requirements, each a setting administrators change. Where the requirements leave
 * a number open, the source of the one taken is named beside it.
 */
export const CALL_DEFAULTS = {
  /** A product limit to verify on the target hardware (RTC-032). */
  participants: 16,
  /** Videos shown at once. */
  videos: 9,
  joinGrantSeconds: 60,
  /** How long media goes on once the control plane stops renewing its authorization (RTC-025). */
  leaseSeconds: 5,
  seatsPerAccount: 1,
  /** How long a call with nobody in it waits before it ends. */
  emptyGraceSeconds: 30,
  ringSeconds: 45,
  /**
   * How long a TURN credential lasts. The REST API for TURN servers that coturn implements
   * (draft-uberti-behave-turn-rest-00, section 2.2) recommends a day.
   */
  turnCredentialSeconds: 86_400,
  /** How long a reconnecting endpoint keeps its place before it counts as gone (RTC-034). */
  reconnectGraceSeconds: 30,
} as const;

/** The form of a meeting's code, as Google Meet writes it: three letters, four, three. */
export const MEETING_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
/** A code as a person typed it, with or without dashes, or a link that ends in one: the code, or `undefined`. */
export function meetingCodeOf(text: string): string | undefined {
  const tail = text.trim().toLowerCase().split(/[/#?]/).filter(Boolean).pop() ?? "";
  const letters = tail.replace(/[^a-z]/g, "");
  if (letters.length !== 10 || /[^a-z-]/.test(tail)) return undefined;
  return `${letters.slice(0, 3)}-${letters.slice(3, 7)}-${letters.slice(7)}`;
}

/*
 * The runtime schemas of the shapes above, as capabilities declare their output and programs read them (JSON Schema).
 * An optional field is listed and not required; a client accepts fields beyond these.
 */
const text = { type: "string" } as const;
const integer = { type: "integer" } as const;
const policySchema = {
  type: "object", required: ["locked", "publish", "endsWithStarter"],
  properties: {
    locked: { type: "boolean", description: "Nobody new comes in without a host letting them." },
    publish: {
      type: "object", description: "Who may publish each kind of media: everyone, or only the hosts.",
      properties: { audio: { enum: ["everyone", "hosts"] }, video: { enum: ["everyone", "hosts"] }, screen: { enum: ["everyone", "hosts"] } },
    },
    endsWithStarter: { type: "boolean", description: "A group call ends when the one who started it leaves." },
  },
} as const;
export const callViewSchema = {
  type: "object", required: ["id", "workspace", "origin", "mode", "state", "createdBy", "createdAt", "policy", "policyRevision", "revision", "mediaEpoch"],
  properties: {
    id: { type: "string", description: "The call's id." }, workspace: text,
    origin: { type: "object", description: "What the call was started from: a meeting, a conversation, a direct call.", properties: { type: text, id: text } },
    mode: { enum: [...callModes] }, state: { enum: [...callStates] }, title: text, createdBy: text, createdAt: integer, startedAt: integer, endedAt: integer,
    policy: policySchema, policyRevision: integer, revision: integer, mediaEpoch: integer,
  },
} as const;
export const participantViewSchema = {
  type: "object", required: ["id", "user", "role", "admission", "endpoints", "stopped"],
  properties: {
    id: { type: "string", description: "The participant's id in the call." },
    user: { type: "object", properties: { id: text, name: text, picture: text } },
    role: { enum: [...participantRoles] }, admission: { enum: [...admissionStates] },
    endpoints: { type: "array", items: { type: "object", properties: { id: text, clientKind: { enum: [...clientKinds] }, mode: { enum: [...endpointModes] }, state: { enum: [...endpointStates] } } } },
    hand: { type: "integer", description: "When the hand was raised, in milliseconds since 1970." },
    stopped: { type: "object", description: "What a host stopped.", properties: { audio: { type: "boolean" }, video: { type: "boolean" }, screen: { type: "boolean" } } },
    joinedAt: integer,
  },
} as const;
export const invitationViewSchema = {
  type: "object", required: ["call", "invitee", "invitedBy", "state", "offeredAt", "expiresAt"],
  properties: {
    call: text, invitee: { type: "object", properties: { id: text, name: text } }, invitedBy: text, state: { enum: [...invitationStates] },
    offeredAt: integer, expiresAt: integer, answeredAt: integer, answeredEndpoint: text,
  },
} as const;
export const admissionSchema = {
  type: "object", required: ["outcome", "role", "reason", "source"],
  properties: { outcome: { enum: ["admit", "wait", "deny"] }, role: { enum: [...participantRoles] }, reason: text, source: text },
} as const;
export const joinAnswerSchema = {
  type: "object", required: ["admission", "call", "participant", "media"],
  properties: {
    admission: admissionSchema, call: callViewSchema, participant: text,
    endpoint: { type: "string", description: "The device's endpoint, once admitted: name it to join again after a refresh." },
    grant: { type: "string", description: "The join grant, for session.open on the signaling connection, within a minute and once." },
    signaling: { type: "string", description: "The path of the signaling WebSocket, on the workspace's own address." },
    iceServers: { type: "array", items: { type: "object", properties: { urls: { type: "array", items: text }, username: text, credential: text } } },
    media: { type: "object", properties: { state: { enum: ["ready", "not_configured", "unavailable"] }, reason: text } },
  },
} as const;
