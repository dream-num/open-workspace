import type { CallPolicy } from "@open-workspace/core/call";
import type { CallAgentRecord, CallRecord, EndpointRecord, InvitationRecord, MediaObjectRecord, ParticipantRecord, RoomBindingRecord, VoiceSessionRecord } from "@open-workspace/rtc-server/repository";
import type { Migration } from "./migration.ts";
import { rtcHearingMigrations, rtcHearingTables } from "./rtc-hearing.ts";

/*
 * The RTC module's tables (modules/rtc, R1): calls, invitations, participants and the devices they use, every row with its organization. A call's policy and a participant's
 * stopped media are small records, kept as JSON text in both databases. One participant per person and call.
 */

const tables = (big: string) => `
  CREATE TABLE rtc_calls (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    origin_type TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    title TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    started_at ${big},
    ended_at ${big},
    end_reason TEXT,
    policy TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    operation_id TEXT,
    empty_since ${big},
    media_epoch INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX rtc_calls_origin ON rtc_calls (workspace_id, origin_type, origin_id, created_at);
  CREATE UNIQUE INDEX rtc_calls_operation ON rtc_calls (workspace_id, operation_id);
  CREATE INDEX rtc_calls_state ON rtc_calls (state, created_at);
  CREATE TABLE rtc_invitations (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    invitee TEXT NOT NULL,
    invitee_name TEXT NOT NULL,
    invited_by TEXT NOT NULL,
    state TEXT NOT NULL,
    offered_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    revision INTEGER NOT NULL,
    answered_at ${big},
    answered_endpoint TEXT,
    PRIMARY KEY (workspace_id, call_id, invitee),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_invitations_invitee ON rtc_invitations (workspace_id, invitee, state);
  CREATE TABLE rtc_participants (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    admission TEXT NOT NULL,
    source TEXT NOT NULL,
    reason TEXT NOT NULL,
    joined_at ${big},
    left_at ${big},
    hand ${big},
    stopped TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, call_id, user_id),
    UNIQUE (workspace_id, call_id, id, user_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_participants_user ON rtc_participants (workspace_id, user_id);
  CREATE TABLE rtc_endpoints (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    client_kind TEXT NOT NULL,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    connection_epoch INTEGER NOT NULL,
    device_ref TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    seen_at ${big} NOT NULL,
    left_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, call_id, participant_id, user_id) REFERENCES rtc_participants (workspace_id, call_id, id, user_id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX rtc_publishing_seat ON rtc_endpoints (workspace_id, call_id, participant_id) WHERE mode = 'publish' AND state <> 'left';
  CREATE INDEX rtc_offer_expiry ON rtc_invitations (expires_at, workspace_id, call_id, invitee) WHERE state = 'offered';
  CREATE INDEX rtc_endpoints_call ON rtc_endpoints (workspace_id, call_id);
`;

const emptyCalls = `
  UPDATE rtc_calls SET empty_since = COALESCE(
    (SELECT MAX(e.left_at) FROM rtc_endpoints e WHERE e.workspace_id = rtc_calls.workspace_id AND e.call_id = rtc_calls.id),
    started_at
  ) WHERE state = 'active' AND empty_since IS NULL AND NOT EXISTS
    (SELECT 1 FROM rtc_endpoints e WHERE e.workspace_id = rtc_calls.workspace_id AND e.call_id = rtc_calls.id AND e.state <> 'left');
  CREATE INDEX rtc_calls_empty ON rtc_calls (empty_since, workspace_id, id) WHERE state = 'active' AND empty_since IS NOT NULL;
`;
/*
 * Where a call's media is and what its endpoints have there (R3; RTC-015, RTC-019, RTC-024). One binding per call,
 * with the epoch and the media version; one row per transport, producer and consumer, under the epoch it was made
 * for. An endpoint's operation makes one object, and the media service's handle names one object of a call.
 */
const media = (big: string) => `
  CREATE TABLE rtc_room_bindings (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    media_epoch INTEGER NOT NULL,
    state TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    node TEXT,
    boot TEXT,
    room_handle TEXT,
    capabilities TEXT,
    version ${big} NOT NULL,
    lease_expires_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_room_bindings_state ON rtc_room_bindings (state, updated_at);
  CREATE TABLE rtc_media_objects (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    media_epoch INTEGER NOT NULL,
    connection_epoch INTEGER NOT NULL,
    kind TEXT NOT NULL,
    direction TEXT,
    source TEXT,
    transport_id TEXT,
    producer_id TEXT,
    handle TEXT,
    state TEXT NOT NULL,
    connected INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    capabilities TEXT,
    close_reason TEXT,
    version ${big} NOT NULL,
    created_at ${big} NOT NULL,
    closed_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, call_id, endpoint_id, operation_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_media_objects_changes ON rtc_media_objects (workspace_id, call_id, version);
  CREATE INDEX rtc_media_objects_open ON rtc_media_objects (workspace_id, call_id, created_at) WHERE state <> 'closed';
  CREATE UNIQUE INDEX rtc_media_objects_handle ON rtc_media_objects (workspace_id, call_id, handle) WHERE handle IS NOT NULL;
`;
const attendance = (big: string) => `
  CREATE TABLE rtc_attendance (
    workspace_id TEXT NOT NULL, call_id TEXT NOT NULL, enabled INTEGER NOT NULL, version INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, call_id), FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls(workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE rtc_attendance_intervals (
    workspace_id TEXT NOT NULL, call_id TEXT NOT NULL, id TEXT NOT NULL, endpoint_id TEXT NOT NULL, user_id TEXT NOT NULL,
    started_at ${big} NOT NULL, ended_at ${big},
    PRIMARY KEY (workspace_id, call_id, id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_attendance(workspace_id, call_id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX rtc_attendance_connected ON rtc_attendance_intervals(workspace_id,call_id,endpoint_id) WHERE ended_at IS NULL;
  CREATE INDEX rtc_attendance_people ON rtc_attendance_intervals(workspace_id,call_id,user_id,started_at);
`;

/*
 * The agent in a call (MA1; docs/design/agent-host.md, sections 2 and 8). A participant says whether it is a person or
 * an agent, and an agent's says whose it is and by which appointment. Its place in the call, the endpoint the server
 * holds for it, its state and whether a host took over are one row per appointment, since a call may later hold a
 * hosting agent and attending ones.
 */
const agents = (big: string) => `
  ALTER TABLE rtc_participants ADD COLUMN kind TEXT NOT NULL DEFAULT 'person';
  ALTER TABLE rtc_participants ADD COLUMN agent TEXT;
  CREATE TABLE rtc_call_agents (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    role TEXT NOT NULL,
    state TEXT NOT NULL,
    blocked TEXT,
    utterance TEXT,
    held INTEGER NOT NULL,
    held_by TEXT,
    held_at ${big},
    joined_at ${big} NOT NULL,
    left_at ${big},
    revision INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, call_id, delegation_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_call_agents_open ON rtc_call_agents (workspace_id, call_id) WHERE left_at IS NULL;
`;
/*
 * A call's voice session (MA1; section 4): which worker process holds it, under which fence of its lease, and where
 * it stands. The lease itself is the cluster's; this row is what a holder's writes are fenced by, and what tells every
 * process that a holder was lost, so that the agent's endpoint shows as reconnecting until another takes it.
 */
const sessions = (big: string) => `
  CREATE TABLE rtc_voice_sessions (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    state TEXT NOT NULL,
    holder TEXT,
    fence ${big} NOT NULL,
    taken_at ${big},
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX rtc_voice_sessions_open ON rtc_voice_sessions (updated_at, workspace_id, call_id) WHERE state <> 'ended';
`;

const floorGrant = (big: string) => `
  ALTER TABLE rtc_voice_sessions ADD COLUMN floor_delegation TEXT;
  ALTER TABLE rtc_voice_sessions ADD COLUMN floor_granted_by TEXT;
  ALTER TABLE rtc_voice_sessions ADD COLUMN floor_granted_at ${big};
`;

export const rtcMigrations: Migration[] = [
  { id: 287, name: "organizer-enabled attendance in one meeting call", sqlite: attendance("INTEGER"), postgres: attendance("BIGINT") },
  { id: 120, name: "calls, invitations, participants and device publishing seats", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 122, name: "recover and index empty call deadlines", sqlite: emptyCalls, postgres: emptyCalls },
  { id: 123, name: "where a call's media is, and the media objects of its endpoints", sqlite: media("INTEGER"), postgres: media("BIGINT") },
  { id: 330, name: "a participant's kind, an agent's place in a call, and the call's voice session with its holder and state",
    sqlite: agents("INTEGER") + sessions("INTEGER"), postgres: agents("BIGINT") + sessions("BIGINT") },
  { id: 415, name: "persisted speaking floor grant per call voice session",
    sqlite: floorGrant("INTEGER"), postgres: floorGrant("BIGINT") },
  ...rtcHearingMigrations,
];
export const rtcTables = ["rtc_calls", "rtc_invitations", "rtc_participants", "rtc_endpoints", "rtc_room_bindings", "rtc_media_objects", "rtc_attendance", "rtc_attendance_intervals", "rtc_call_agents", "rtc_voice_sessions", ...rtcHearingTables] as const;

const optional = <T>(value: T | null) => value === null ? undefined : value;
const number = (value: number | string | null) => value === null ? undefined : Number(value);
const set = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

export interface CallRow {
  workspace_id: string; id: string; origin_type: string; origin_id: string; mode: string; state: string; title: string | null; created_by: string; created_at: number | string;
  started_at: number | string | null; ended_at: number | string | null; end_reason: string | null; policy: string; policy_revision: number; revision: number;
  operation_id: string | null; empty_since: number | string | null; media_epoch: number;
}
export const callValues = (call: CallRecord) => [
  call.workspace, call.id, call.originType, call.originId, call.mode, call.state, call.title ?? null, call.createdBy, call.createdAt, call.startedAt ?? null,
  call.endedAt ?? null, call.endReason ?? null, JSON.stringify(call.policy), call.policyRevision, call.revision, call.operationId ?? null, call.emptySince ?? null,
  call.mediaEpoch,
];
export const callColumns = "workspace_id, id, origin_type, origin_id, mode, state, title, created_by, created_at, started_at, ended_at, end_reason, policy, policy_revision, revision, operation_id, empty_since, media_epoch";
export const callUpdate = "origin_type = excluded.origin_type, origin_id = excluded.origin_id, mode = excluded.mode, state = excluded.state, title = excluded.title, started_at = excluded.started_at, ended_at = excluded.ended_at, end_reason = excluded.end_reason, policy = excluded.policy, policy_revision = excluded.policy_revision, revision = excluded.revision, operation_id = excluded.operation_id, empty_since = excluded.empty_since, media_epoch = excluded.media_epoch";
export const callRow = (row: CallRow): CallRecord => ({
  id: row.id, workspace: row.workspace_id, originType: row.origin_type, originId: row.origin_id, mode: row.mode as CallRecord["mode"], state: row.state as CallRecord["state"],
  ...set("title", optional(row.title)), createdBy: row.created_by, createdAt: Number(row.created_at), ...set("startedAt", number(row.started_at)),
  ...set("endedAt", number(row.ended_at)), ...set("endReason", optional(row.end_reason)), policy: JSON.parse(row.policy) as CallPolicy,
  policyRevision: Number(row.policy_revision), revision: Number(row.revision), ...set("operationId", optional(row.operation_id)), ...set("emptySince", number(row.empty_since)),
  mediaEpoch: Number(row.media_epoch),
});

export interface InvitationRow {
  workspace_id: string; call_id: string; invitee: string; invitee_name: string; invited_by: string; state: string; offered_at: number | string; expires_at: number | string;
  revision: number; answered_at: number | string | null; answered_endpoint: string | null;
}
export const invitationColumns = "workspace_id, call_id, invitee, invitee_name, invited_by, state, offered_at, expires_at, revision, answered_at, answered_endpoint";
export const invitationUpdate = "invitee_name = excluded.invitee_name, invited_by = excluded.invited_by, state = excluded.state, offered_at = excluded.offered_at, expires_at = excluded.expires_at, revision = excluded.revision, answered_at = excluded.answered_at, answered_endpoint = excluded.answered_endpoint";
export const invitationValues = (entry: InvitationRecord) => [
  entry.workspace, entry.call, entry.invitee, entry.inviteeName, entry.invitedBy, entry.state, entry.offeredAt, entry.expiresAt, entry.revision, entry.answeredAt ?? null, entry.answeredEndpoint ?? null,
];
export const invitationRow = (row: InvitationRow): InvitationRecord => ({
  workspace: row.workspace_id, call: row.call_id, invitee: row.invitee, inviteeName: row.invitee_name, invitedBy: row.invited_by, state: row.state as InvitationRecord["state"],
  offeredAt: Number(row.offered_at), expiresAt: Number(row.expires_at), revision: row.revision, ...set("answeredAt", number(row.answered_at)), ...set("answeredEndpoint", optional(row.answered_endpoint)),
});

/** Select the small working set before transferring participant and endpoint records to the API. */
export function stageParticipantsSql(mark: (index: number) => string) {
  return `SELECT * FROM rtc_participants WHERE workspace_id = ${mark(1)} AND call_id = ${mark(2)} AND (
    id = ${mark(3)} OR admission = 'waiting' OR (admission = 'admitted' AND (
      kind = 'agent' OR hand IS NOT NULL OR id IN (
        SELECT id FROM rtc_participants WHERE workspace_id = ${mark(4)} AND call_id = ${mark(5)} AND admission = 'admitted'
        ORDER BY joined_at IS NULL, joined_at, id LIMIT ${mark(6)}
      ) OR id IN (
        SELECT participant_id FROM rtc_media_objects WHERE workspace_id = ${mark(7)} AND call_id = ${mark(8)}
        AND kind = 'producer' AND state IN ('active', 'paused')
      )
    ))
  ) ORDER BY joined_at IS NULL, joined_at, id`;
}

export interface ParticipantRow {
  workspace_id: string; id: string; call_id: string; user_id: string; name: string; role: string; admission: string; source: string; reason: string;
  joined_at: number | string | null; left_at: number | string | null; hand: number | string | null; stopped: string; revision: number; kind: string; agent: string | null;
}
export const participantColumns = "workspace_id, id, call_id, user_id, name, role, admission, source, reason, joined_at, left_at, hand, stopped, revision, kind, agent";
export const participantUpdate = "call_id = excluded.call_id, user_id = excluded.user_id, name = excluded.name, role = excluded.role, admission = excluded.admission, source = excluded.source, reason = excluded.reason, joined_at = excluded.joined_at, left_at = excluded.left_at, hand = excluded.hand, stopped = excluded.stopped, revision = excluded.revision, kind = excluded.kind, agent = excluded.agent";
export const participantValues = (entry: ParticipantRecord) => [
  entry.workspace, entry.id, entry.call, entry.user, entry.name, entry.role, entry.admission, entry.source, entry.reason, entry.joinedAt ?? null, entry.leftAt ?? null,
  entry.hand ?? null, JSON.stringify(entry.stopped), entry.revision, entry.kind ?? "person", entry.agent ? JSON.stringify(entry.agent) : null,
];
export const participantRow = (row: ParticipantRow): ParticipantRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, user: row.user_id, name: row.name, role: row.role as ParticipantRecord["role"],
  admission: row.admission as ParticipantRecord["admission"], source: row.source, reason: row.reason, ...set("joinedAt", number(row.joined_at)),
  ...set("leftAt", number(row.left_at)), ...set("hand", number(row.hand)), stopped: JSON.parse(row.stopped) as ParticipantRecord["stopped"], revision: Number(row.revision),
  // A participant is an agent only with both: the kind and whose agent it is.
  ...(row.kind === "agent" && row.agent ? { kind: "agent" as const, agent: JSON.parse(row.agent) as NonNullable<ParticipantRecord["agent"]> } : {}),
});

export interface CallAgentRow {
  workspace_id: string; call_id: string; delegation_id: string; participant_id: string; endpoint_id: string; agent_id: string; person_id: string; role: string;
  state: string; blocked: string | null; utterance: string | null; held: number; held_by: string | null; held_at: number | string | null;
  joined_at: number | string; left_at: number | string | null; revision: number;
}
export const callAgentColumns = "workspace_id, call_id, delegation_id, participant_id, endpoint_id, agent_id, person_id, role, state, blocked, utterance, held, held_by, held_at, joined_at, left_at, revision";
export const callAgentUpdate = "participant_id = excluded.participant_id, endpoint_id = excluded.endpoint_id, state = excluded.state, blocked = excluded.blocked, utterance = excluded.utterance, held = excluded.held, held_by = excluded.held_by, held_at = excluded.held_at, joined_at = excluded.joined_at, left_at = excluded.left_at, revision = excluded.revision";
export const callAgentValues = (entry: CallAgentRecord) => [
  entry.workspace, entry.call, entry.delegation, entry.participant, entry.endpoint, entry.agent, entry.person, entry.role, entry.state, entry.blocked ?? null,
  entry.utterance ?? null, entry.held ? 1 : 0, entry.heldBy ?? null, entry.heldAt ?? null, entry.joinedAt, entry.leftAt ?? null, entry.revision,
];
export const callAgentRow = (row: CallAgentRow): CallAgentRecord => ({
  workspace: row.workspace_id, call: row.call_id, delegation: row.delegation_id, participant: row.participant_id, endpoint: row.endpoint_id, agent: row.agent_id,
  person: row.person_id, role: row.role as CallAgentRecord["role"], state: row.state as CallAgentRecord["state"],
  ...set("blocked", optional(row.blocked) as CallAgentRecord["blocked"]), ...set("utterance", optional(row.utterance)), held: Number(row.held) === 1,
  ...set("heldBy", optional(row.held_by)), ...set("heldAt", number(row.held_at)), joinedAt: Number(row.joined_at), ...set("leftAt", number(row.left_at)), revision: Number(row.revision),
});

export interface VoiceSessionRow {
  workspace_id: string; call_id: string; state: string; holder: string | null; fence: number | string; taken_at: number | string | null; updated_at: number | string;
  floor_delegation: string | null; floor_granted_by: string | null; floor_granted_at: number | string | null;
}
export const voiceSessionColumns = "workspace_id, call_id, state, holder, fence, taken_at, updated_at, floor_delegation, floor_granted_by, floor_granted_at";
export const voiceSessionUpdate = "state = excluded.state, holder = excluded.holder, fence = excluded.fence, taken_at = excluded.taken_at, updated_at = excluded.updated_at, floor_delegation = excluded.floor_delegation, floor_granted_by = excluded.floor_granted_by, floor_granted_at = excluded.floor_granted_at";
export const voiceSessionValues = (entry: VoiceSessionRecord) => [
  entry.workspace, entry.call, entry.state, entry.holder ?? null, entry.fence, entry.takenAt ?? null, entry.updatedAt,
  entry.floorDelegation ?? null, entry.floorGrantedBy ?? null, entry.floorGrantedAt ?? null,
];
export const voiceSessionRow = (row: VoiceSessionRow): VoiceSessionRecord => ({
  workspace: row.workspace_id, call: row.call_id, state: row.state as VoiceSessionRecord["state"], ...set("holder", optional(row.holder)), fence: Number(row.fence),
  ...set("takenAt", number(row.taken_at)), updatedAt: Number(row.updated_at),
  ...set("floorDelegation", optional(row.floor_delegation)), ...set("floorGrantedBy", optional(row.floor_granted_by)), ...set("floorGrantedAt", number(row.floor_granted_at)),
});

export interface EndpointRow {
  workspace_id: string; id: string; call_id: string; participant_id: string; user_id: string; client_kind: string; mode: string; state: string; connection_epoch: number; device_ref: string; protocol_version: number;
  created_at: number | string; seen_at: number | string; left_at: number | string | null;
}
export const endpointColumns = "workspace_id, id, call_id, participant_id, user_id, client_kind, mode, state, connection_epoch, device_ref, protocol_version, created_at, seen_at, left_at";
export const endpointUpdate = "participant_id = excluded.participant_id, user_id = excluded.user_id, client_kind = excluded.client_kind, mode = excluded.mode, state = excluded.state, connection_epoch = excluded.connection_epoch, seen_at = excluded.seen_at, left_at = excluded.left_at";
export const endpointValues = (entry: EndpointRecord) => [
  entry.workspace, entry.id, entry.call, entry.participant, entry.user, entry.clientKind, entry.mode, entry.state, entry.connectionEpoch, entry.deviceRef, entry.protocolVersion, entry.createdAt, entry.seenAt, entry.leftAt ?? null,
];
export const endpointRow = (row: EndpointRow): EndpointRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, participant: row.participant_id, user: row.user_id, clientKind: row.client_kind as EndpointRecord["clientKind"],
  mode: row.mode as EndpointRecord["mode"], state: row.state as EndpointRecord["state"], connectionEpoch: Number(row.connection_epoch), deviceRef: row.device_ref, protocolVersion: row.protocol_version, createdAt: Number(row.created_at),
  seenAt: Number(row.seen_at), ...set("leftAt", number(row.left_at)),
});

export interface BindingRow {
  workspace_id: string; call_id: string; provider: string; media_epoch: number; state: string; operation_id: string; node: string | null; boot: string | null;
  room_handle: string | null; capabilities: string | null; version: number | string; lease_expires_at: number | string; updated_at: number | string;
}
/** An agent has no signaling session to reconnect. Keep the final eligibility check inside the call transaction. */
export const reconnectingRoomsSql = (through: string, limit: string) => `
  SELECT b.workspace_id AS workspace, b.call_id AS call
  FROM rtc_room_bindings b
  WHERE b.state = 'ready' AND EXISTS (
    SELECT 1 FROM rtc_endpoints e
    WHERE e.workspace_id = b.workspace_id AND e.call_id = b.call_id
      AND e.state = 'reconnecting' AND e.client_kind <> 'agent' AND e.seen_at <= ${through}
  )
  ORDER BY b.updated_at, b.workspace_id, b.call_id LIMIT ${limit}`;

export const bindingColumns = "workspace_id, call_id, provider, media_epoch, state, operation_id, node, boot, room_handle, capabilities, version, lease_expires_at, updated_at";
export const bindingUpdate = "provider = excluded.provider, media_epoch = excluded.media_epoch, state = excluded.state, operation_id = excluded.operation_id, node = excluded.node, boot = excluded.boot, room_handle = excluded.room_handle, capabilities = excluded.capabilities, version = excluded.version, lease_expires_at = excluded.lease_expires_at, updated_at = excluded.updated_at";
export const bindingValues = (entry: RoomBindingRecord) => [
  entry.workspace, entry.call, entry.provider, entry.mediaEpoch, entry.state, entry.operationId, entry.node ?? null, entry.boot ?? null, entry.roomHandle ?? null,
  entry.capabilities === undefined ? null : JSON.stringify(entry.capabilities), entry.version, entry.leaseExpiresAt, entry.updatedAt,
];
export const bindingRow = (row: BindingRow): RoomBindingRecord => ({
  workspace: row.workspace_id, call: row.call_id, provider: row.provider, mediaEpoch: Number(row.media_epoch), state: row.state as RoomBindingRecord["state"],
  operationId: row.operation_id, ...set("node", optional(row.node)), ...set("boot", optional(row.boot)), ...set("roomHandle", optional(row.room_handle)),
  ...set("capabilities", row.capabilities === null ? undefined : JSON.parse(row.capabilities) as RoomBindingRecord["capabilities"]),
  version: Number(row.version), leaseExpiresAt: Number(row.lease_expires_at), updatedAt: Number(row.updated_at),
});

export interface MediaObjectRow {
  workspace_id: string; id: string; call_id: string; endpoint_id: string; participant_id: string; media_epoch: number; connection_epoch: number; kind: string;
  direction: string | null; source: string | null; transport_id: string | null; producer_id: string | null; handle: string | null; state: string; connected: number;
  operation_id: string; capabilities: string | null; close_reason: string | null; version: number | string; created_at: number | string; closed_at: number | string | null;
}
export const mediaObjectColumns = "workspace_id, id, call_id, endpoint_id, participant_id, media_epoch, connection_epoch, kind, direction, source, transport_id, producer_id, handle, state, connected, operation_id, capabilities, close_reason, version, created_at, closed_at";
export const mediaObjectUpdate = "handle = excluded.handle, state = excluded.state, connected = excluded.connected, capabilities = excluded.capabilities, close_reason = excluded.close_reason, version = excluded.version, closed_at = excluded.closed_at";
export const mediaObjectValues = (entry: MediaObjectRecord) => [
  entry.workspace, entry.id, entry.call, entry.endpoint, entry.participant, entry.mediaEpoch, entry.connectionEpoch, entry.kind, entry.direction ?? null, entry.source ?? null,
  entry.transport ?? null, entry.producer ?? null, entry.handle ?? null, entry.state, entry.connected ? 1 : 0, entry.operationId,
  entry.capabilities === undefined ? null : JSON.stringify(entry.capabilities), entry.closeReason ?? null, entry.version, entry.createdAt, entry.closedAt ?? null,
];
export const mediaObjectRow = (row: MediaObjectRow): MediaObjectRecord => ({
  workspace: row.workspace_id, id: row.id, call: row.call_id, endpoint: row.endpoint_id, participant: row.participant_id, mediaEpoch: Number(row.media_epoch),
  connectionEpoch: Number(row.connection_epoch), kind: row.kind as MediaObjectRecord["kind"], ...set("direction", optional(row.direction) as MediaObjectRecord["direction"]),
  ...set("source", optional(row.source) as MediaObjectRecord["source"]), ...set("transport", optional(row.transport_id)), ...set("producer", optional(row.producer_id)),
  ...set("handle", optional(row.handle)), state: row.state as MediaObjectRecord["state"], connected: Number(row.connected) === 1, operationId: row.operation_id,
  ...set("capabilities", row.capabilities === null ? undefined : JSON.parse(row.capabilities) as MediaObjectRecord["capabilities"]),
  ...set("closeReason", optional(row.close_reason)), version: Number(row.version), createdAt: Number(row.created_at), ...set("closedAt", number(row.closed_at)),
});
