/*
 * Calls (R1; docs/requirements-rtc-meet.md, sections 4 to 6). What Chat, Meet, the RTC module, the recording,
 * transcription and minutes modules, the page and the native apps say to each other about a call, written once.
 * The shared contracts describe the state machines, permissions and scoped join grant (RTC-004).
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

import { agentFaceSchema, type AgentFace, type AgentOwnerState } from "./agent-face.ts";
import { callPresentationSchema, type CallPresentation } from "./call-presentation.ts";

/** The resource type of a call, as authorization and the live channel know it. */
export const CALL_RESOURCE = "rtc.call";
/** A call's waiting room: who asks to be let in, which only those who may admit read. */
export const LOBBY_RESOURCE = "rtc.lobby";

/** What a call was started from, by the module that owns it: `meet.meeting`, `meet.call`, `chat.conversation`. */
export interface CallOrigin { type: string; id: string }

/** Origins that support private voice requests from a participant's own microphone. */
export function supportsPersonalAgent(origin: CallOrigin): boolean {
  return origin.type === "meet.meeting" || origin.type === "chat.conversation";
}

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
 * The kinds of an endpoint as a call shows it: a device's, or `agent`, the endpoint the server holds for a Workspace
 * Agent that joined as a participant (AGH-100, AGH-104). `agent` is output only: joining takes `clientKinds`, so no
 * device and no program may claim it.
 */
export const endpointClientKinds = [...clientKinds, "agent"] as const;
export type EndpointClientKind = (typeof endpointClientKinds)[number];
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
  if (!participantRoles.includes(role) || !callActions.includes(action)) return false;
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
export const transcriptActions = ["transcript.create", "transcript.read", "transcript.edit", "transcript.export", "transcript.share"] as const;
export const minutesActions = ["minutes.generate", "minutes.read", "minutes.edit", "minutes.export", "minutes.share"] as const;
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
  "transcript.create": "editor", "transcript.read": "viewer", "transcript.edit": "editor", "transcript.export": "editor", "transcript.share": "manager",
  "minutes.generate": "editor", "minutes.read": "viewer", "minutes.edit": "editor", "minutes.export": "editor", "minutes.share": "manager",
};
/** The role a person has on an artifact: its owner manages it; anyone else has what they were granted, or nothing. */
export function artifactRole(access: ArtifactAccess, user: string): ArtifactRole | undefined {
  if (access.owner === user) return "manager";
  return access.grants.filter((grant) => grant.user === user && artifactRoles.includes(grant.role))
    .reduce<ArtifactRole | undefined>((best, grant) => !best || artifactRoles.indexOf(grant.role) > artifactRoles.indexOf(best) ? grant.role : best, undefined);
}
/** Whether a person may do an action on an artifact. Organization roles and call roles are not asked (RTC-027). */
export function artifactAllows(access: ArtifactAccess, user: string, action: ArtifactAction): boolean {
  const needed = neededRole[action];
  if (!Object.hasOwn(neededRole, action) || needed === "call") return false;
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
  /** The agents that hear the room now, which whoever may see the call is shown, before joining too (AGH-111). Absent when none does. */
  listening?: ListeningState[];
  /** The workspace file currently presented in the call, if one is (MA4; AGH-130). */
  presenting?: CallPresentation;
  /** Maximum call duration in minutes under the organization's policy (up to 1440 = 24 hours). */
  maxDurationMinutes?: number;
}

export interface EndpointView {
  id: string;
  clientKind: EndpointClientKind;
  mode: EndpointMode;
  state: EndpointState;
}

/**
 * What a participant is (docs/design/agent-host.md, section 2): a person, or a Workspace Agent that joined as a
 * participant of its own. A view without a kind is a person's, as every view was before agents joined.
 */
export const participantKinds = ["person", "agent"] as const;
export type ParticipantKind = (typeof participantKinds)[number];
/** The role an agent holds in a call: hosting the meeting or attending for an invitee (AGH-025). */
export const callAgentRoles = ["host", "attending"] as const;
export type CallAgentRole = (typeof callAgentRoles)[number];
/** The agent a participant is: whose it is, whether it hosts by an appointment now, its role and the face it is shown with. */
export interface AgentParticipant {
  /** The person the agent acts for, by user id; its own `user` is its agent account. */
  of: string;
  /** The display name of the person the agent acts for, shown as "Attending for <Name>" (AGH-190). */
  forName?: string;
  /** Whether a hosting appointment of this call is in force for it. */
  hosting: boolean;
  /** Whether this agent hosts the call or attends for an invitee (AGH-025). */
  role?: CallAgentRole;
  /** Who appointed this agent to the call, by user id. */
  appointedBy?: string;
  face?: AgentFace;
  /** Owner avatar picture URL for composite agent avatars in Meet (AGV0, AGV1). */
  ownerPicture?: string;
  /** Owner membership state for departed/erased fallback styling (AGV0, OFF1). */
  ownerState?: AgentOwnerState;
  /** True when this agent belongs to the organization rather than an individual member. */
  organizationAgent?: boolean;
}
/**
 * That an agent hears the whole room, which everyone in the call is shown, before joining too (AGH-111): the agent's
 * participant, who turned it on and when, and whether notes are taken, which is when the live transcript is kept as
 * the host's (AGH-114). An attending agent hears without the host's act: `by` is then its own person (AGH-191).
 */
export interface ListeningState { participant: string; by: string; since: number; notes: boolean; name?: string; face?: AgentFace }

/** A participant as the others in the call see them. */
export interface ParticipantView {
  id: string;
  user: { id: string; name: string; picture?: string };
  /** Absent for a person. */
  kind?: ParticipantKind;
  /** Present when `kind` is `agent`. A client marks the participant as AI and never shows it as a person. */
  agent?: AgentParticipant;
  role: ParticipantRole;
  admission: AdmissionState;
  endpoints: EndpointView[];
  /** A raised hand, with when it was raised. */
  hand?: number;
  /** Current roster revision of a raised hand, for a moderator acting on the observed queue. */
  handRevision?: number;
  /** What a host stopped: the participant turns it on again themselves, if the rules let them (RTC-012). */
  stopped: { audio: boolean; video: boolean; screen: boolean };
  joinedAt?: number;
}

export interface InvitationView {
  call: string;
  invitee: { id: string; name: string };
  invitedBy: string;
  invitedByName?: string;
  invitedByPicture?: string;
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
  /** The media binding for which this grant was issued. */
  epoch: number;
  /** The endpoint session that requested this grant, when its authority versions connections. */
  connectionEpoch?: number;
}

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
  /** Maximum duration of a meeting call in minutes (24 hours = 1440 minutes, Google Meet Business Plus). */
  maxDurationMinutes: 1440,
} as const;

/*
 * The runtime schemas of the shapes above, as capabilities declare their output and programs read them (JSON Schema).
 * An optional field is listed and not required; a client accepts fields beyond these.
 */
const text = { type: "string", minLength: 1 } as const;
const integer = { type: "integer" } as const;
const policySchema = {
  type: "object", required: ["locked", "publish", "endsWithStarter"],
  properties: {
    locked: { type: "boolean", description: "Nobody new comes in without a host letting them." },
    publish: {
      type: "object", required: ["audio", "video", "screen"], description: "Who may publish each kind of media: everyone, or only the hosts.",
      properties: { audio: { enum: ["everyone", "hosts"] }, video: { enum: ["everyone", "hosts"] }, screen: { enum: ["everyone", "hosts"] } },
    },
    endsWithStarter: { type: "boolean", description: "A group call ends when the one who started it leaves." },
  },
} as const;
export const listeningStateSchema = {
  type: "object", required: ["participant", "by", "since", "notes"], description: "An agent that hears the whole room now.",
  properties: {
    participant: { type: "string", minLength: 1, description: "The listening agent's participant id in the call." },
    by: { type: "string", minLength: 1, description: "Who turned hearing on, by user id; an attending agent's own person." },
    since: { type: "integer", minimum: 0, description: "When it was turned on, in milliseconds since 1970." },
    notes: { type: "boolean", description: "Whether notes are taken: the live transcript is then kept as the host's." },
    name: { type: "string", minLength: 1, description: "The listening agent's display name, so people before joining see who listens." },
    face: agentFaceSchema,
  },
} as const;
export const callViewSchema = {
  type: "object", required: ["id", "workspace", "origin", "mode", "state", "createdBy", "createdAt", "policy", "policyRevision", "revision", "mediaEpoch"],
  properties: {
    id: { type: "string", description: "The call's id." }, workspace: text,
    origin: { type: "object", required: ["type", "id"], description: "What the call was started from: a meeting, a conversation, a direct call.", properties: { type: text, id: text } },
    mode: { enum: [...callModes] }, state: { enum: [...callStates] }, title: text, createdBy: text, createdAt: integer, startedAt: integer, endedAt: integer,
    policy: policySchema, policyRevision: integer, revision: integer, mediaEpoch: integer,
    listening: { type: "array", items: listeningStateSchema, description: "The agents that hear the room now; absent when none does." },
    presenting: callPresentationSchema,
    maxDurationMinutes: { ...integer, minimum: 1, maximum: 1440, description: "Maximum call duration in minutes (up to 1440 = 24 hours)." },
  },
} as const;
export const endpointViewSchema = {
  type: "object", required: ["id", "clientKind", "mode", "state"],
  properties: { id: text, clientKind: { enum: [...endpointClientKinds] }, mode: { enum: [...endpointModes] }, state: { enum: [...endpointStates] } },
} as const;
export const agentParticipantSchema = {
  type: "object", required: ["of", "hosting"], description: "The agent a participant is, when its kind is agent.",
  properties: {
    of: { type: "string", minLength: 1, description: "The person the agent acts for, by user id." },
    forName: { type: "string", minLength: 1, description: "The display name of the person the agent acts for." },
    hosting: { type: "boolean", description: "Whether a hosting appointment of this call is in force for it." },
    role: { enum: [...callAgentRoles], description: "Whether this agent hosts the call or attends for an invitee." },
    appointedBy: { type: "string", minLength: 1, description: "Who appointed this agent to the call, by user id." },
    face: agentFaceSchema,
  },
} as const;
export const participantViewSchema = {
  type: "object", required: ["id", "user", "role", "admission", "endpoints", "stopped"],
  properties: {
    id: { type: "string", description: "The participant's id in the call." },
    user: { type: "object", required: ["id", "name"], properties: { id: text, name: text, picture: text } },
    kind: { enum: [...participantKinds], description: "person, or agent for a Workspace Agent that joined as a participant. Absent for a person." },
    agent: agentParticipantSchema,
    role: { enum: [...participantRoles] }, admission: { enum: [...admissionStates] },
    endpoints: { type: "array", items: endpointViewSchema },
    hand: { type: "integer", description: "When the hand was raised, in milliseconds since 1970." },
    handRevision: { type: "integer", minimum: 1, description: "The current participant revision for a raised hand. Submit it with rtc.hand.lower." },
    stopped: { type: "object", required: ["audio", "video", "screen"], description: "What a host stopped.", properties: { audio: { type: "boolean" }, video: { type: "boolean" }, screen: { type: "boolean" } } },
    joinedAt: integer,
  },
} as const;
export const invitationViewSchema = {
  type: "object", required: ["call", "invitee", "invitedBy", "state", "offeredAt", "expiresAt"],
  properties: {
    call: text, invitee: { type: "object", required: ["id", "name"], properties: { id: text, name: text } }, invitedBy: text, invitedByName: text, invitedByPicture: text, state: { enum: [...invitationStates] },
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
    iceServers: { type: "array", items: { type: "object", required: ["urls"], properties: { urls: { type: "array", items: text }, username: text, credential: text } } },
    media: { type: "object", required: ["state"], properties: { state: { enum: ["ready", "not_configured", "unavailable"] }, reason: text } },
  },
} as const;

/** The authoritative ownership of a transport, published source or subscription (RTC-024). */
export interface MediaObjectBinding {
  workspace: string;
  call: string;
  endpoint: string;
  epoch: number;
  kind: "transport" | "producer" | "consumer";
  /** A suspended or closed source cannot be subscribed to. */
  active: boolean;
}
export const mediaObjectBindingSchema = {
  type: "object", required: ["workspace", "call", "endpoint", "epoch", "kind", "active"],
  properties: { workspace: text, call: text, endpoint: text, epoch: { ...integer, minimum: 0 },
    kind: { enum: ["transport", "producer", "consumer"] }, active: { type: "boolean" } },
} as const;
export const joinGrantSchema = {
  type: "object", required: ["v", "aud", "org", "call", "participant", "endpoint", "sub", "actions", "iat", "exp", "jti", "policy", "epoch"],
  properties: { v: { const: 1 }, aud: { const: JOIN_GRANT_AUDIENCE }, org: text, call: text, participant: text, endpoint: text, sub: text,
    actions: { type: "array", items: { enum: [...callActions] }, uniqueItems: true },
    iat: { ...integer, minimum: 0 }, exp: { ...integer, minimum: 0 }, jti: text, policy: { ...integer, minimum: 0 }, epoch: { ...integer, minimum: 0 }, connectionEpoch: { ...integer, minimum: 1 } },
} as const;

/** Control-plane records (RTC-015–017). Provider handles remain inside the server and never enter a join answer. */
export interface RtcRoomBinding {
  callId: string;
  providerId: string;
  nodeId: string;
  roomHandle: string;
  mediaEpoch: number;
  leaseExpiresAt: number;
}
export interface EndpointSession extends EndpointView {
  participantId: string;
  deviceRef: string;
  protocolVersion: number;
  connectionEpoch: number;
  publishSeat: boolean;
}
export interface Participant extends ParticipantView {
  callId: string;
  permissionRevision: number;
}
export interface CallInvitation extends InvitationView { revision: number }
export const trackStates = ["live", "paused", "ended"] as const;
export interface TrackRef {
  id: string;
  endpointId: string;
  source: TrackSource;
  kind: "audio" | "video";
  providerHandle: string;
  mediaEpoch: number;
  state: typeof trackStates[number];
}
const revision = { ...integer, minimum: 0 };
export const rtcRoomBindingSchema = {
  type: "object", required: ["callId", "providerId", "nodeId", "roomHandle", "mediaEpoch", "leaseExpiresAt"],
  properties: { callId: text, providerId: text, nodeId: text, roomHandle: text, mediaEpoch: revision, leaseExpiresAt: revision },
} as const;
export const endpointSessionSchema = {
  type: "object", required: [...endpointViewSchema.required, "participantId", "deviceRef", "protocolVersion", "connectionEpoch", "publishSeat"],
  properties: { ...endpointViewSchema.properties, participantId: text, deviceRef: text, protocolVersion: { ...integer, minimum: 1 },
    connectionEpoch: revision, publishSeat: { type: "boolean" } },
} as const;
export const participantSchema = {
  type: "object", required: [...participantViewSchema.required, "callId", "permissionRevision"],
  properties: { ...participantViewSchema.properties, callId: text, permissionRevision: revision },
} as const;
export const callInvitationSchema = {
  type: "object", required: [...invitationViewSchema.required, "revision"],
  properties: { ...invitationViewSchema.properties, revision },
} as const;
export const trackRefSchema = {
  type: "object", required: ["id", "endpointId", "source", "kind", "providerHandle", "mediaEpoch", "state"],
  properties: { id: text, endpointId: text, source: { enum: [...trackSources] }, kind: { enum: ["audio", "video"] },
    providerHandle: text, mediaEpoch: revision, state: { enum: [...trackStates] } },
  oneOf: [{ properties: { source: { enum: ["microphone", "screen-audio"] }, kind: { const: "audio" } } },
    { properties: { source: { enum: ["camera", "screen"] }, kind: { const: "video" } } }],
} as const;
