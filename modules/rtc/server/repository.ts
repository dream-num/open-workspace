import type {
  AdmissionState, CallMode, CallPolicy, CallState, ClientKind, EndpointMode, EndpointState, InvitationState, ParticipantRole, TrackSource,
} from "@open-workspace/core/call";
import { token } from "@open-workspace/server-core/module";

/*
 * What the RTC module keeps (RTC-015 to RTC-020; requirements, section 4.1): calls with the binding of their media,
 * invitations, participants, endpoints and tracks, every row with its organization. The SQL that answers it is in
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
  /**
   * The binding of its media (RtcRoomBinding): the provider, the node and the room there, the epoch that only rises,
   * and the lease of the node on it (RTC-019). No id of an in-process object is kept as a permanent id.
   */
  media: { provider?: string; node?: string; room?: string; epoch: number; leaseUntil?: number };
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
}

export interface EndpointRecord {
  id: string;
  workspace: string;
  call: string;
  participant: string;
  user: string;
  clientKind: ClientKind;
  mode: EndpointMode;
  state: EndpointState;
  /** Raised by every signaling session the endpoint opens: an older connection cannot act for it (RTC-034). */
  connectionEpoch: number;
  createdAt: number;
  seenAt: number;
  leftAt?: number;
}

/** A track's business record (TrackRef): its handle at the media provider is kept with the epoch it belongs to. */
export interface TrackRecord {
  id: string;
  workspace: string;
  call: string;
  endpoint: string;
  participant: string;
  source: TrackSource;
  kind: "audio" | "video";
  handle: string;
  mediaEpoch: number;
  state: "live" | "paused" | "closed";
  createdAt: number;
}

export interface RtcRepository {
  call(workspace: string, id: string): Promise<CallRecord | undefined>;
  putCall(call: CallRecord): Promise<void>;
  /** The call started with this key, for starting the same call twice. */
  callByOperation(workspace: string, operationId: string): Promise<CallRecord | undefined>;
  /** The calls of an origin, newest first. */
  callsOf(workspace: string, originType: string, originId: string, limit: number): Promise<CallRecord[]>;
  /** The calls a person took part in or was invited to, newest first: their call history. */
  callsWith(workspace: string, user: string, limit: number): Promise<CallRecord[]>;
  /** Calls that have not ended, in every organization, for the timers after a restart. */
  unfinished(limit: number): Promise<CallRecord[]>;

  invitations(workspace: string, call: string): Promise<InvitationRecord[]>;
  putInvitation(invitation: InvitationRecord): Promise<void>;
  /** A person's invitations in these states, newest first: what rings for them. */
  invitationsFor(workspace: string, user: string, states: InvitationState[]): Promise<InvitationRecord[]>;

  participants(workspace: string, call: string): Promise<ParticipantRecord[]>;
  participant(workspace: string, id: string): Promise<ParticipantRecord | undefined>;
  /** A person's participant in a call: one per person and call, however many devices they join with (RTC-016). */
  participantOf(workspace: string, call: string, user: string): Promise<ParticipantRecord | undefined>;
  putParticipant(participant: ParticipantRecord): Promise<void>;

  endpoints(workspace: string, call: string): Promise<EndpointRecord[]>;
  endpoint(workspace: string, id: string): Promise<EndpointRecord | undefined>;
  putEndpoint(endpoint: EndpointRecord): Promise<void>;

  tracks(workspace: string, call: string): Promise<TrackRecord[]>;
  putTrack(track: TrackRecord): Promise<void>;

  /** Records a join grant as used; false when it was already (RTC-023). Grants past `before` are forgotten. */
  useGrant(id: string, workspace: string, expiresAt: number, now: number): Promise<boolean>;

  atomically<T>(change: (store: RtcRepository) => Promise<T>): Promise<T>;
}

export const RTC_REPOSITORY = token<RtcRepository>("rtc.repository", "where calls, invitations, participants, endpoints and tracks are kept");
