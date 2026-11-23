import type { CallPolicy } from "@open-workspace/core/call";
import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord } from "@open-workspace/rtc-server/repository";
import type { Migration } from "./migration.ts";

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
export const rtcMigrations: Migration[] = [
  { id: 120, name: "calls, invitations, participants and device publishing seats", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 122, name: "recover and index empty call deadlines", sqlite: emptyCalls, postgres: emptyCalls },
];
export const rtcTables = ["rtc_calls", "rtc_invitations", "rtc_participants", "rtc_endpoints"] as const;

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

export interface ParticipantRow {
  workspace_id: string; id: string; call_id: string; user_id: string; name: string; role: string; admission: string; source: string; reason: string;
  joined_at: number | string | null; left_at: number | string | null; hand: number | string | null; stopped: string; revision: number;
}
export const participantColumns = "workspace_id, id, call_id, user_id, name, role, admission, source, reason, joined_at, left_at, hand, stopped, revision";
export const participantUpdate = "call_id = excluded.call_id, user_id = excluded.user_id, name = excluded.name, role = excluded.role, admission = excluded.admission, source = excluded.source, reason = excluded.reason, joined_at = excluded.joined_at, left_at = excluded.left_at, hand = excluded.hand, stopped = excluded.stopped, revision = excluded.revision";
export const participantValues = (entry: ParticipantRecord) => [
  entry.workspace, entry.id, entry.call, entry.user, entry.name, entry.role, entry.admission, entry.source, entry.reason, entry.joinedAt ?? null, entry.leftAt ?? null,
  entry.hand ?? null, JSON.stringify(entry.stopped), entry.revision,
];
export const participantRow = (row: ParticipantRow): ParticipantRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, user: row.user_id, name: row.name, role: row.role as ParticipantRecord["role"],
  admission: row.admission as ParticipantRecord["admission"], source: row.source, reason: row.reason, ...set("joinedAt", number(row.joined_at)),
  ...set("leftAt", number(row.left_at)), ...set("hand", number(row.hand)), stopped: JSON.parse(row.stopped) as ParticipantRecord["stopped"], revision: Number(row.revision),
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
