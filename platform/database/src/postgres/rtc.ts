import type { RtcRepository } from "@open-workspace/rtc-server/repository";
import {
  callColumns, callRow, callUpdate, callValues, endpointColumns, endpointRow, endpointUpdate, endpointValues, invitationColumns, invitationRow, invitationUpdate,
  invitationValues, participantColumns, participantRow, participantUpdate, participantValues,
  type CallRow, type EndpointRow, type InvitationRow, type ParticipantRow,
} from "../schema/rtc.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

const marks = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `$${index + from}`).join(", ");

export function postgresRtc(database: PostgresDatabase): RtcRepository {
  return repositoryOf<RtcRepository>(database, {
    call: async (on, workspace, id) => { const row = (await on.query<CallRow>("SELECT * FROM rtc_calls WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && callRow(row); },
    async putCall(on, entry) { await on.query(`INSERT INTO rtc_calls (${callColumns}) VALUES (${marks(18)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${callUpdate}`, callValues(entry)); },
    callByOperation: async (on, workspace, operationId) => {
      const row = (await on.query<CallRow>("SELECT * FROM rtc_calls WHERE workspace_id = $1 AND operation_id = $2 ORDER BY created_at LIMIT 1", [workspace, operationId])).rows[0];
      return row && callRow(row);
    },
    callsOf: async (on, workspace, type, id, limit) => (await on.query<CallRow>(
      "SELECT * FROM rtc_calls WHERE workspace_id = $1 AND origin_type = $2 AND origin_id = $3 ORDER BY created_at DESC, id DESC LIMIT $4", [workspace, type, id, limit])).rows.map(callRow),
    callsWith: async (on, workspace, user, limit) => (await on.query<CallRow>(`SELECT * FROM rtc_calls WHERE workspace_id = $1 AND id IN (
        SELECT call_id FROM rtc_participants WHERE workspace_id = $1 AND user_id = $2 UNION SELECT call_id FROM rtc_invitations WHERE workspace_id = $1 AND invitee = $2)
      ORDER BY created_at DESC, id DESC LIMIT $3`, [workspace, user, limit])).rows.map(callRow),
    emptyCalls: async (on, cutoff, limit) => (await on.query<CallRow>(
      "SELECT * FROM rtc_calls WHERE state = 'active' AND empty_since <= $1 ORDER BY empty_since, workspace_id, id LIMIT $2", [cutoff, limit])).rows.map(callRow),
    expiring: async (on, at, limit) => (await on.query<InvitationRow>(
      "SELECT * FROM rtc_invitations WHERE state = 'offered' AND expires_at <= $1 ORDER BY expires_at, workspace_id, call_id, invitee LIMIT $2", [at, limit])).rows.map(invitationRow),
    invitations: async (on, workspace, id) => (await on.query<InvitationRow>("SELECT * FROM rtc_invitations WHERE workspace_id = $1 AND call_id = $2 ORDER BY offered_at, invitee", [workspace, id])).rows.map(invitationRow),
    async putInvitation(on, entry) {
      await on.query(`INSERT INTO rtc_invitations (${invitationColumns}) VALUES (${marks(11)}) ON CONFLICT (workspace_id, call_id, invitee) DO UPDATE SET ${invitationUpdate}`, invitationValues(entry));
    },
    invitationsFor: async (on, workspace, user, states) => (await on.query<InvitationRow>(
      "SELECT * FROM rtc_invitations WHERE workspace_id = $1 AND invitee = $2 AND state = ANY($3) ORDER BY offered_at DESC, call_id DESC", [workspace, user, states])).rows.map(invitationRow),
    participants: async (on, workspace, id) => (await on.query<ParticipantRow>(
      "SELECT * FROM rtc_participants WHERE workspace_id = $1 AND call_id = $2 ORDER BY joined_at IS NULL, joined_at, id", [workspace, id])).rows.map(participantRow),
    participant: async (on, workspace, id) => { const row = (await on.query<ParticipantRow>("SELECT * FROM rtc_participants WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && participantRow(row); },
    participantOf: async (on, workspace, id, user) => {
      const row = (await on.query<ParticipantRow>("SELECT * FROM rtc_participants WHERE workspace_id = $1 AND call_id = $2 AND user_id = $3", [workspace, id, user])).rows[0];
      return row && participantRow(row);
    },
    async putParticipant(on, entry) {
      await on.query(`INSERT INTO rtc_participants (${participantColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${participantUpdate}`, participantValues(entry));
    },
    endpoints: async (on, workspace, id) => (await on.query<EndpointRow>("SELECT * FROM rtc_endpoints WHERE workspace_id = $1 AND call_id = $2 ORDER BY created_at, id", [workspace, id])).rows.map(endpointRow),
    endpoint: async (on, workspace, id) => { const row = (await on.query<EndpointRow>("SELECT * FROM rtc_endpoints WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && endpointRow(row); },
    async putEndpoint(on, entry) {
      await on.query(`INSERT INTO rtc_endpoints (${endpointColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${endpointUpdate}`, endpointValues(entry));
    },
    readRules: (_on, read) => withTransactionReads(database, read),
  });
}
