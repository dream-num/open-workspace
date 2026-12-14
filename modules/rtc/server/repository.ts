import type { AgentFace } from "@open-workspace/core/agent-face";
import type {
  AdmissionState, CallMode, CallPolicy, CallState, EndpointClientKind, EndpointMode, EndpointState, InvitationState, ParticipantRole, TrackSource,
} from "@open-workspace/core/call";
import type { AgentBlock, AgentState } from "@open-workspace/core/call-agent";
import type { MediaRtpCapabilities } from "@open-workspace/core/media-service";
import { token } from "@open-workspace/server-core/module";
import type { RtcHearingRepository } from "./hearing-repository.ts";
export type { CaptionPreferenceRecord, CaptionReaderRecord, CaptionRecord, CaptionTranslationRecord, ListeningRecord, RtcHearingRepository, VoiceUtteranceRecord } from "./hearing-repository.ts";

/*
 * What the RTC module keeps (RTC-015 to RTC-020; requirements, section 4.1): calls, invitations, participants, device sessions, where a call's media is and the media objects of its endpoints, every row with its organization. The SQL that answers it is in
 * platform/database; the memory store is for tests. A call's state is the database's alone: nothing of it lives in a
 * bus or only in a process (section 2).
 */

export interface CallRecord {
  id: string;
  workspace: string;
  originType: string;
  originId: string;
  mode: CallMode;
  state: CallState;
  title?: string;
  createdBy: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** Why it ended: `ended` by someone, `missed`, `declined`, `cancelled`, `empty`, `failed`. */
  endReason?: string;
  policy: CallPolicy;
  policyRevision: number;
  revision: number;
  /** The key it was started with, so that starting it again answers it (RTC-018). */
  operationId?: string;
  /** Since when nobody is connected, while it is active: the grace before it ends (section 9.1). */
  emptySince?: number;
  /** The generation of the call's media: raised each time its room is placed, and named by every grant and request (RTC-019). */
  mediaEpoch: number;
}

/**
 * Where a call's media is, and under which epoch (RTC-015, RTC-019, RTC-020). The row is the intent: `placing` is
 * written before the media service is asked, with the operation that asks, and `ready` once it answered, so that a
 * request whose answer was lost is looked up by that operation and never assumed to have failed. `closing` is
 * written when the call is over, and `closed` once the service said the room is gone.
 */
export interface RoomBindingRecord {
  workspace: string;
  call: string;
  /** The registered provider: `mediasoup` is the project's own service. */
  provider: string;
  mediaEpoch: number;
  state: "placing" | "ready" | "closing" | "closed";
  /** The operation that places the room at this epoch, or closes it: the key its result is looked up by. */
  operationId: string;
  node?: string;
  /** The start of the node the room was made under: a room of another start is gone. */
  boot?: string;
  roomHandle?: string;
  /** What the room's router speaks, as the service answered it. */
  capabilities?: MediaRtpCapabilities;
  /** The call's media version: raised by every change to its media objects that others see (RTC-029). */
  version: number;
  leaseExpiresAt: number;
  updatedAt: number;
}

/**
 * A transport, a producer or a consumer of an endpoint, under the epoch it was made for (RTC-015, RTC-024). `id` is
 * the workspace's own and is what clients name; `handle` is the media service's and never leaves the server. A row is
 * `pending` from before the service is asked until it answered; `closing` from the moment it must end until the
 * service confirmed, and nobody is shown it or may use it meanwhile.
 */
export interface MediaObjectRecord {
  workspace: string;
  id: string;
  call: string;
  endpoint: string;
  participant: string;
  mediaEpoch: number;
  /** The endpoint's connection that made it: a page loaded again has none of the earlier ones left (RTC-034). */
  connectionEpoch: number;
  kind: "transport" | "producer" | "consumer";
  /** A transport's. */
  direction?: "send" | "recv";
  /** A producer's. */
  source?: TrackSource;
  /** A producer's and a consumer's transport, by its id here. */
  transport?: string;
  /** A consumer's producer, by its id here. */
  producer?: string;
  handle?: string;
  state: "pending" | "active" | "paused" | "closing" | "closed";
  /** A transport's: its DTLS parameters were exchanged. */
  connected: boolean;
  /** The key of the act that made it, unique in its endpoint: the same act again answers this object (RTC-018). */
  operationId: string;
  /** A receiving transport's: what its device can receive. */
  capabilities?: MediaRtpCapabilities;
  closeReason?: string;
  /** The call's media version at its last change. */
  version: number;
  createdAt: number;
  closedAt?: number;
}

export interface InvitationRecord {
  workspace: string;
  call: string;
  invitee: string;
  inviteeName: string;
  invitedBy: string;
  state: InvitationState;
  offeredAt: number;
  expiresAt: number;
  revision: number;
  answeredAt?: number;
  answeredEndpoint?: string;
}

export interface ParticipantRecord {
  id: string;
  workspace: string;
  call: string;
  user: string;
  name: string;
  role: ParticipantRole;
  admission: AdmissionState;
  /** Where the admission in effect came from, and why, as the origin's rules said (RTC-022). */
  source: string;
  reason: string;
  joinedAt?: number;
  leftAt?: number;
  hand?: number;
  stopped: { audio: boolean; video: boolean; screen: boolean };
  revision: number;
  /** Absent for a person. An agent's `user` is its agent account (AGH-100). */
  kind?: "agent";
  /** Whose agent it is, the appointment that put it here and the role it gives, and the face it is drawn with. */
  agent?: { of: string; forName?: string; delegation: string; role: CallAgentRecord["role"]; face?: AgentFace; organizationAgent?: boolean };
}

/**
 * An agent's place in a call, by its appointment (MA1; docs/design/agent-host.md, sections 2 and 8): its participant,
 * the endpoint the server holds for it, what it does now and whether a host took over. The appointment itself is the
 * delegations' (AGENT_DELEGATIONS); this row ends when the agent leaves the call.
 */
export interface CallAgentRecord {
  workspace: string;
  call: string;
  delegation: string;
  participant: string;
  endpoint: string;
  /** The agent's account, and the person it acts for. */
  agent: string;
  person: string;
  role: "host" | "attendee";
  state: AgentState;
  blocked?: AgentBlock;
  utterance?: string;
  /** A host took over: it hears and notes, and neither speaks nor acts (AGH-175). */
  held: boolean;
  heldBy?: string;
  heldAt?: number;
  joinedAt: number;
  leftAt?: number;
  revision: number;
}

/**
 * A call's voice session (section 4): one worker process holds it under a lease of the cluster's, and this row names
 * that holding's fence. `waiting`: nobody took it yet. `held`. `lost`: its holder's lease ran out, and the agent's
 * endpoint shows as reconnecting until another process takes it. `ended`: no agent of the call needs it any more.
 */
export interface VoiceSessionRecord {
  workspace: string;
  call: string;
  state: "waiting" | "held" | "lost" | "ended";
  holder?: string;
  /** The fence of the holding that last took it; a later one's is greater, and a write under an older one matches nothing. */
  fence: number;
  takenAt?: number;
  updatedAt: number;
  /** Delegation currently granted the speaking floor across processes (AX5, AGH-025). */
  floorDelegation?: string;
  floorGrantedBy?: string;
  floorGrantedAt?: number;
}

export interface EndpointRecord {
  id: string;
  workspace: string;
  call: string;
  participant: string;
  user: string;
  /** `agent` for the endpoint the server holds for an agent: never taken from a join (AGH-100, AGH-104). */
  clientKind: EndpointClientKind;
  mode: EndpointMode;
  state: EndpointState;
  /** Raised by every signaling session the endpoint opens: an older connection cannot act for it (RTC-034). */
  connectionEpoch: number;
  deviceRef: string;
  protocolVersion: number;
  createdAt: number;
  seenAt: number;
  leftAt?: number;
}

/** An admitted device was actually connected during this half-open interval. */
export interface AttendanceInterval {
  user: string;
  name: string;
  started: number;
  ended: number;
  /** Set for an agent's endpoint: a report lists agents apart from people (AGH-100). */
  agent?: boolean;
}
export interface AttendanceSetting { enabled: boolean; version: number }

export interface RtcRepository extends RtcHearingRepository {
  attendanceSetting(workspace: string, call: string): Promise<AttendanceSetting | undefined>;
  putAttendanceSetting(workspace: string, call: string, setting: AttendanceSetting): Promise<void>;
  openAttendance(endpoint: EndpointRecord, id: string, at: number): Promise<void>;
  closeAttendance(workspace: string, call: string, at: number, endpoint?: string): Promise<void>;
  attendanceIntervals(workspace: string, call: string): Promise<AttendanceInterval[]>;
  call(workspace: string, id: string): Promise<CallRecord | undefined>;
  putCall(call: CallRecord): Promise<void>;
  /** The call started with this key, for starting the same call twice. */
  callByOperation(workspace: string, operationId: string): Promise<CallRecord | undefined>;
  /** The calls of an origin, newest first. */
  callsOf(workspace: string, originType: string, originId: string, limit: number): Promise<CallRecord[]>;
  /** The calls a person took part in or was invited to, newest first: their call history. */
  callsWith(workspace: string, user: string, limit: number): Promise<CallRecord[]>;
  /** Offered invitations due to expire, including those left by a stopped process. */
  expiring(at: number, limit: number): Promise<InvitationRecord[]>;
  /** Active calls whose last endpoint left at or before the cutoff. */
  emptyCalls(cutoff: number, limit: number): Promise<CallRecord[]>;

  invitations(workspace: string, call: string): Promise<InvitationRecord[]>;
  putInvitation(invitation: InvitationRecord): Promise<void>;
  /** A person's invitations in these states, newest first: what rings for them. */
  invitationsFor(workspace: string, user: string, states: InvitationState[]): Promise<InvitationRecord[]>;

  participants(workspace: string, call: string): Promise<ParticipantRecord[]>;
  /** Stage tiles, self, raised hands, agents, publishers and potential knocks. The service filters visibility. */
  stageRoster(workspace: string, call: string, self: string, seats: number): Promise<{ participants: ParticipantRecord[]; endpoints: EndpointRecord[] }>;
  participant(workspace: string, id: string): Promise<ParticipantRecord | undefined>;
  /** A person's participant in a call: one per person and call, however many devices they join with (RTC-016). */
  participantOf(workspace: string, call: string, user: string): Promise<ParticipantRecord | undefined>;
  putParticipant(participant: ParticipantRecord): Promise<void>;

  endpoints(workspace: string, call: string, participant?: string): Promise<EndpointRecord[]>;
  /** Count distinct occupied seats, including devices still inside their reconnect grace period. */
  occupiedSeats(workspace: string, call: string): Promise<number>;
  endpoint(workspace: string, id: string): Promise<EndpointRecord | undefined>;
  putEndpoint(endpoint: EndpointRecord): Promise<void>;

  binding(workspace: string, call: string): Promise<RoomBindingRecord | undefined>;
  putBinding(binding: RoomBindingRecord): Promise<void>;
  /** Only the acknowledged rooms still on this placement. Never overwrite a newer binding or its revision. */
  renewBindings(bindings: readonly RoomBindingRecord[], expiresAt: number, at: number): Promise<void>;
  /** Candidates only. The call transaction rechecks each endpoint and its grace period. */
  reconnectingRooms(through: number, limit: number): Promise<{ workspace: string; call: string }[]>;
  /** Bindings in these states, the longest untouched first, of every organization: what the sweep reconciles. */
  bindings(states: RoomBindingRecord["state"][], limit: number): Promise<RoomBindingRecord[]>;
  mediaObject(workspace: string, id: string): Promise<MediaObjectRecord | undefined>;
  /** A call's media objects that are not closed, oldest first. */
  openMediaObjects(workspace: string, call: string, scope?: { endpoint: string; includeProducers?: boolean }): Promise<MediaObjectRecord[]>;
  /** A call's media objects changed after a media version, in the order they changed, closed ones too. */
  mediaObjectsSince(workspace: string, call: string, version: number): Promise<MediaObjectRecord[]>;
  /** The object an endpoint's operation made, for answering the same operation again. */
  mediaObjectByOperation(workspace: string, call: string, endpoint: string, operationId: string): Promise<MediaObjectRecord | undefined>;
  /** The object the media service knows by this handle, for what the service reports on its own. */
  mediaObjectByHandle(workspace: string, call: string, handle: string): Promise<MediaObjectRecord | undefined>;
  putMediaObject(object: MediaObjectRecord): Promise<void>;

  /** The agents of a call, those that left too, in the order they joined. */
  callAgents(workspace: string, call: string): Promise<CallAgentRecord[]>;
  callAgent(workspace: string, call: string, delegation: string): Promise<CallAgentRecord | undefined>;
  putCallAgent(agent: CallAgentRecord): Promise<void>;
  voiceSession(workspace: string, call: string): Promise<VoiceSessionRecord | undefined>;
  putVoiceSession(session: VoiceSessionRecord): Promise<void>;
  /** The voice sessions that have not ended, the longest untouched first, of every organization: what the workers hold. */
  openVoiceSessions(limit: number): Promise<VoiceSessionRecord[]>;

  /** Current admission rules and membership reads share the write transaction. */
  readRules<T>(read: () => Promise<T>): Promise<T>;
  /**
   * One transaction. A transaction that may read Chat's conversations and members, as admission to a call from a
   * conversation does, names the organization it reads them in: on PostgreSQL that part of Chat is locked when the
   * transaction begins, and a read of a part it did not name is refused (decision 0068).
   */
  atomically<T>(change: (store: RtcRepository) => Promise<T>): Promise<T>;
  atomically<T>(organization: string, change: (store: RtcRepository) => Promise<T>): Promise<T>;
}

export const RTC_REPOSITORY = token<RtcRepository>("rtc.repository", "where calls, invitations, participants, device endpoints and their media are kept");
