import type { RtcRepository } from "@open-workspace/rtc-server/repository";
import {
  callColumns, callRow, callUpdate, callValues, endpointColumns, endpointRow, endpointUpdate, endpointValues, invitationColumns, invitationRow, invitationUpdate,
  invitationValues, participantColumns, participantRow, participantUpdate, participantValues,
  type CallRow, type EndpointRow, type InvitationRow, type ParticipantRow,
} from "../schema/rtc.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");

export function sqliteRtc(database: SqliteDatabase): RtcRepository {
  const sql = (text: string) => database.prepare(text);
  const call = sql("SELECT * FROM rtc_calls WHERE workspace_id = ? AND id = ?");
  const putCall = sql(`INSERT INTO rtc_calls (${callColumns}) VALUES (${marks(18)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${callUpdate}`);
  const byOperation = sql("SELECT * FROM rtc_calls WHERE workspace_id = ? AND operation_id = ? ORDER BY created_at LIMIT 1");
  const callsOf = sql("SELECT * FROM rtc_calls WHERE workspace_id = ? AND origin_type = ? AND origin_id = ? ORDER BY created_at DESC, id DESC LIMIT ?");
  const callsWith = sql(`SELECT * FROM rtc_calls WHERE workspace_id = ? AND id IN (
      SELECT call_id FROM rtc_participants WHERE workspace_id = ? AND user_id = ? UNION SELECT call_id FROM rtc_invitations WHERE workspace_id = ? AND invitee = ?)
    ORDER BY created_at DESC, id DESC LIMIT ?`);
  const emptyCalls = sql("SELECT * FROM rtc_calls WHERE state = 'active' AND empty_since <= ? ORDER BY empty_since, workspace_id, id LIMIT ?");
  const expiring = sql("SELECT * FROM rtc_invitations WHERE state = 'offered' AND expires_at <= ? ORDER BY expires_at, workspace_id, call_id, invitee LIMIT ?");
  const invitations = sql("SELECT * FROM rtc_invitations WHERE workspace_id = ? AND call_id = ? ORDER BY offered_at, invitee");
  const putInvitation = sql(`INSERT INTO rtc_invitations (${invitationColumns}) VALUES (${marks(11)}) ON CONFLICT (workspace_id, call_id, invitee) DO UPDATE SET ${invitationUpdate}`);
  const participants = sql("SELECT * FROM rtc_participants WHERE workspace_id = ? AND call_id = ? ORDER BY joined_at IS NULL, joined_at, id");
  const participant = sql("SELECT * FROM rtc_participants WHERE workspace_id = ? AND id = ?");
  const participantOf = sql("SELECT * FROM rtc_participants WHERE workspace_id = ? AND call_id = ? AND user_id = ?");
  const putParticipant = sql(`INSERT INTO rtc_participants (${participantColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${participantUpdate}`);
  const endpoints = sql("SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND call_id = ? ORDER BY created_at, id");
  const endpoint = sql("SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND id = ?");
  const putEndpoint = sql(`INSERT INTO rtc_endpoints (${endpointColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${endpointUpdate}`);
  return repositoryOf<RtcRepository>(database, {
    call: (workspace, id) => { const row = call.get(workspace, id) as CallRow | undefined; return row && callRow(row); },
    putCall: (entry) => void putCall.run(...callValues(entry)),
    callByOperation: (workspace, operationId) => { const row = byOperation.get(workspace, operationId) as CallRow | undefined; return row && callRow(row); },
    callsOf: (workspace, type, id, limit) => (callsOf.all(workspace, type, id, limit) as CallRow[]).map(callRow),
    callsWith: (workspace, user, limit) => (callsWith.all(workspace, workspace, user, workspace, user, limit) as CallRow[]).map(callRow),
    emptyCalls: (cutoff, limit) => (emptyCalls.all(cutoff, limit) as CallRow[]).map(callRow),
    expiring: (at, limit) => (expiring.all(at, limit) as InvitationRow[]).map(invitationRow),
    invitations: (workspace, id) => (invitations.all(workspace, id) as InvitationRow[]).map(invitationRow),
    putInvitation: (entry) => void putInvitation.run(...invitationValues(entry)),
    invitationsFor: (workspace, user, states) => (database.prepare(`SELECT * FROM rtc_invitations WHERE workspace_id = ? AND invitee = ? AND state IN (${marks(states.length)})
      ORDER BY offered_at DESC, call_id DESC`).all(workspace, user, ...states) as InvitationRow[]).map(invitationRow),
    participants: (workspace, id) => (participants.all(workspace, id) as ParticipantRow[]).map(participantRow),
    participant: (workspace, id) => { const row = participant.get(workspace, id) as ParticipantRow | undefined; return row && participantRow(row); },
    participantOf: (workspace, id, user) => { const row = participantOf.get(workspace, id, user) as ParticipantRow | undefined; return row && participantRow(row); },
    putParticipant: (entry) => void putParticipant.run(...participantValues(entry)),
    endpoints: (workspace, id) => (endpoints.all(workspace, id) as EndpointRow[]).map(endpointRow),
    endpoint: (workspace, id) => { const row = endpoint.get(workspace, id) as EndpointRow | undefined; return row && endpointRow(row); },
    putEndpoint: (entry) => void putEndpoint.run(...endpointValues(entry)),
    readRules: (read) => withTransactionReads(database, read),
  });
}
