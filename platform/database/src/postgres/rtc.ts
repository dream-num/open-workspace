import type { AttendanceInterval, CaptionPreferenceRecord, CaptionReaderRecord, CaptionRecord, CaptionTranslationRecord, ListeningRecord, RtcRepository, VoiceUtteranceRecord } from "@open-workspace/rtc-server/repository";
import {
  captionColumns, captionPreferenceColumns, captionPreferenceRow, captionPreferenceUpdate, captionPreferenceValues,
  captionReaderColumns, captionReaderRow, captionReaderValues, captionRow, captionTranslationColumns, captionTranslationRow,
  captionTranslationUpdate, captionTranslationValues, captionValues, listeningColumns, listeningRow, listeningUpdate, listeningValues,
  voiceUtteranceColumns, voiceUtteranceRow, voiceUtteranceUpdate, voiceUtteranceValues,
  type CaptionPreferenceRow, type CaptionReaderRow, type CaptionRow, type CaptionTranslationRow, type ListeningRow, type VoiceUtteranceRow,
} from "../schema/rtc-hearing.ts";
import {
  callColumns, callRow, callUpdate, callValues, endpointColumns, endpointRow, endpointUpdate, endpointValues, invitationColumns, invitationRow, invitationUpdate,
  invitationValues, participantColumns, participantRow, participantUpdate, participantValues, stageParticipantsSql,
  bindingColumns, bindingRow, bindingUpdate, bindingValues, reconnectingRoomsSql, mediaObjectColumns, mediaObjectRow, mediaObjectUpdate, mediaObjectValues,
  type BindingRow, type CallRow, type EndpointRow, type InvitationRow, type MediaObjectRow, type ParticipantRow,
  callAgentColumns, callAgentRow, callAgentUpdate, callAgentValues, voiceSessionColumns, voiceSessionRow, voiceSessionUpdate, voiceSessionValues,
  type CallAgentRow, type VoiceSessionRow,
} from "../schema/rtc.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

const marks = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `$${index + from}`).join(", ");

export function postgresRtc(database: PostgresDatabase): RtcRepository {
  const one = <Row, Out>(rows: Row[], read: (row: Row) => Out) => rows[0] === undefined ? undefined : read(rows[0]);
  return repositoryOf<RtcRepository>(database, {
    async attendanceSetting(on, ws, call) {
      const row = (await on.query<{ enabled: number; version: number }>("SELECT enabled,version FROM rtc_attendance WHERE workspace_id=$1 AND call_id=$2", [ws, call])).rows[0];
      return row && { enabled: !!row.enabled, version: row.version };
    },
    async putAttendanceSetting(on, ws, call, setting) {
      await on.query("INSERT INTO rtc_attendance (workspace_id,call_id,enabled,version) VALUES ($1,$2,$3,$4) ON CONFLICT (workspace_id,call_id) DO UPDATE SET enabled=excluded.enabled,version=excluded.version",
        [ws, call, Number(setting.enabled), setting.version]);
    },
    async openAttendance(on, e, id, at) {
      await on.query(`INSERT INTO rtc_attendance_intervals (workspace_id,call_id,id,endpoint_id,user_id,started_at)
        SELECT workspace_id,call_id,$3,$4,$5,$6::bigint FROM rtc_attendance WHERE workspace_id=$1 AND call_id=$2 AND enabled=1 ON CONFLICT DO NOTHING`,
        [e.workspace, e.call, id, e.id, e.user, at]);
    },
    async closeAttendance(on, ws, call, at, endpoint) {
      await on.query("UPDATE rtc_attendance_intervals SET ended_at=GREATEST(started_at,$3) WHERE workspace_id=$1 AND call_id=$2 AND ended_at IS NULL" + (endpoint ? " AND endpoint_id=$4" : ""),
        [ws, call, at, ...(endpoint ? [endpoint] : [])]);
    },
    async attendanceIntervals(on, ws, call) {
      const result = await on.query<AttendanceInterval & { kind: string }>(`SELECT i.user_id AS "user",p.name,i.started_at AS started,i.ended_at AS ended,p.kind AS kind
        FROM rtc_attendance_intervals i JOIN rtc_participants p ON p.workspace_id=i.workspace_id AND p.call_id=i.call_id AND p.user_id=i.user_id
        WHERE i.workspace_id=$1 AND i.call_id=$2 AND i.ended_at IS NOT NULL ORDER BY i.user_id,i.started_at,i.ended_at`, [ws, call]);
      return result.rows.map(({ kind, ...row }) => ({ ...row, started: Number(row.started), ended: Number(row.ended), ...(kind === "agent" && { agent: true }) }));
    },
    binding: async (on, workspace, id) => one((await on.query<BindingRow>("SELECT * FROM rtc_room_bindings WHERE workspace_id = $1 AND call_id = $2", [workspace, id])).rows, bindingRow),
    async putBinding(on, entry) {
      await on.query(`INSERT INTO rtc_room_bindings (${bindingColumns}) VALUES (${marks(13)}) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${bindingUpdate}`, bindingValues(entry));
    },
    async renewBindings(on, bindings, expiresAt, at) {
      if (!bindings.length) return;
      await on.query(`UPDATE rtc_room_bindings AS b SET lease_expires_at = GREATEST(b.lease_expires_at, $1), updated_at = GREATEST(b.updated_at, $2)
        FROM unnest($3::text[], $4::text[], $5::int[], $6::text[]) AS r(workspace_id, call_id, media_epoch, operation_id)
        WHERE b.workspace_id = r.workspace_id AND b.call_id = r.call_id
          AND b.media_epoch = r.media_epoch AND b.operation_id = r.operation_id AND b.state = 'ready'`,
      [expiresAt, at, bindings.map(b => b.workspace), bindings.map(b => b.call), bindings.map(b => b.mediaEpoch), bindings.map(b => b.operationId)]);
    },
    reconnectingRooms: async (on, through, limit) => (await on.query<{ workspace: string; call: string }>(
      reconnectingRoomsSql("$1", "$2"), [through, limit])).rows,
    bindings: async (on, states, limit) => (await on.query<BindingRow>(
      "SELECT * FROM rtc_room_bindings WHERE state = ANY($1) ORDER BY updated_at, workspace_id, call_id LIMIT $2", [states, limit])).rows.map(bindingRow),
    mediaObject: async (on, workspace, id) => one((await on.query<MediaObjectRow>("SELECT * FROM rtc_media_objects WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows, mediaObjectRow),
    openMediaObjects: async (on, workspace, id, scope) => {
      const where = !scope ? "" : scope.includeProducers ? " AND (endpoint_id = $3 OR kind = 'producer')" : " AND endpoint_id = $3";
      return (await on.query<MediaObjectRow>(
        `SELECT * FROM rtc_media_objects WHERE workspace_id = $1 AND call_id = $2 AND state <> 'closed'${where} ORDER BY created_at, id`,
        scope ? [workspace, id, scope.endpoint] : [workspace, id])).rows.map(mediaObjectRow);
    },
    mediaObjectsSince: async (on, workspace, id, version) => (await on.query<MediaObjectRow>(
      "SELECT * FROM rtc_media_objects WHERE workspace_id = $1 AND call_id = $2 AND version > $3 ORDER BY version, created_at, id", [workspace, id, version])).rows.map(mediaObjectRow),
    mediaObjectByOperation: async (on, workspace, id, endpointId, operationId) => one((await on.query<MediaObjectRow>(
      "SELECT * FROM rtc_media_objects WHERE workspace_id = $1 AND call_id = $2 AND endpoint_id = $3 AND operation_id = $4", [workspace, id, endpointId, operationId])).rows, mediaObjectRow),
    mediaObjectByHandle: async (on, workspace, id, handle) => one((await on.query<MediaObjectRow>(
      "SELECT * FROM rtc_media_objects WHERE workspace_id = $1 AND call_id = $2 AND handle = $3", [workspace, id, handle])).rows, mediaObjectRow),
    async putMediaObject(on, entry) {
      await on.query(`INSERT INTO rtc_media_objects (${mediaObjectColumns}) VALUES (${marks(21)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${mediaObjectUpdate}`, mediaObjectValues(entry));
    },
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
    async stageRoster(on, workspace, id, self, seats) {
      const rows = (await on.query<ParticipantRow>(stageParticipantsSql(index => "$" + index),
        [workspace, id, self, workspace, id, seats, workspace, id])).rows;
      const devices = (await on.query<EndpointRow>(`SELECT * FROM rtc_endpoints WHERE workspace_id = $1 AND call_id = $2 AND state <> 'left'
        AND participant_id = ANY($3) ORDER BY created_at, id`, [workspace, id, rows.map(row => row.id)])).rows;
      return { participants: rows.map(participantRow), endpoints: devices.map(endpointRow) };
    },
    participant: async (on, workspace, id) => { const row = (await on.query<ParticipantRow>("SELECT * FROM rtc_participants WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && participantRow(row); },
    participantOf: async (on, workspace, id, user) => {
      const row = (await on.query<ParticipantRow>("SELECT * FROM rtc_participants WHERE workspace_id = $1 AND call_id = $2 AND user_id = $3", [workspace, id, user])).rows[0];
      return row && participantRow(row);
    },
    async putParticipant(on, entry) {
      await on.query(`INSERT INTO rtc_participants (${participantColumns}) VALUES (${marks(16)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${participantUpdate}`, participantValues(entry));
    },
    endpoints: async (on, workspace, id, participant) => (await on.query<EndpointRow>(
      `SELECT * FROM rtc_endpoints WHERE workspace_id = $1 AND call_id = $2${participant === undefined ? "" : " AND participant_id = $3"} ORDER BY created_at, id`,
      participant === undefined ? [workspace, id] : [workspace, id, participant])).rows.map(endpointRow),
    occupiedSeats: async (on, workspace, id) => (await on.query<{ seats: number }>(
      "SELECT COUNT(DISTINCT participant_id)::integer AS seats FROM rtc_endpoints WHERE workspace_id = $1 AND call_id = $2 AND state <> 'left'", [workspace, id])).rows[0]!.seats,
    endpoint: async (on, workspace, id) => { const row = (await on.query<EndpointRow>("SELECT * FROM rtc_endpoints WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && endpointRow(row); },
    async putEndpoint(on, entry) {
      await on.query(`INSERT INTO rtc_endpoints (${endpointColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${endpointUpdate}`, endpointValues(entry));
    },
    callAgents: async (on, workspace, id) => (await on.query<CallAgentRow>(
      "SELECT * FROM rtc_call_agents WHERE workspace_id = $1 AND call_id = $2 ORDER BY joined_at, delegation_id", [workspace, id])).rows.map(callAgentRow),
    callAgent: async (on, workspace, id, delegation) => one((await on.query<CallAgentRow>(
      "SELECT * FROM rtc_call_agents WHERE workspace_id = $1 AND call_id = $2 AND delegation_id = $3", [workspace, id, delegation])).rows, callAgentRow),
    async putCallAgent(on, entry) {
      await on.query(`INSERT INTO rtc_call_agents (${callAgentColumns}) VALUES (${marks(17)}) ON CONFLICT (workspace_id, call_id, delegation_id) DO UPDATE SET ${callAgentUpdate}`, callAgentValues(entry));
    },
    voiceSession: async (on, workspace, id) => one((await on.query<VoiceSessionRow>("SELECT * FROM rtc_voice_sessions WHERE workspace_id = $1 AND call_id = $2", [workspace, id])).rows, voiceSessionRow),
    async putVoiceSession(on, entry) {
      await on.query(`INSERT INTO rtc_voice_sessions (${voiceSessionColumns}) VALUES (${marks(10)}) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${voiceSessionUpdate}`, voiceSessionValues(entry));
    },
    openVoiceSessions: async (on, limit) => (await on.query<VoiceSessionRow>(
      "SELECT * FROM rtc_voice_sessions WHERE state <> 'ended' ORDER BY updated_at, workspace_id, call_id LIMIT $1", [limit])).rows.map(voiceSessionRow),
    readRules: (_on, read) => withTransactionReads(database, read),
    ...postgresHearing,
  }, { lock: "rtc", reads: ["chat", "meet", "organization"], readParts: ["chat"] });
}

/** A call's hearing (MA2): captions' readers, the agents that hear, and final captions while the call runs. */
const postgresHearing = {
  async captionReaders(on: Queryable, workspace: string, call: string) {
    return (await on.query<CaptionReaderRow>("SELECT * FROM rtc_caption_readers WHERE workspace_id = $1 AND call_id = $2 ORDER BY since, participant_id", [workspace, call])).rows.map(captionReaderRow);
  },
  async putCaptionReader(on: Queryable, entry: CaptionReaderRecord) {
    await on.query(`INSERT INTO rtc_caption_readers (${captionReaderColumns}) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (workspace_id, call_id, participant_id) DO NOTHING`, captionReaderValues(entry));
  },
  async removeCaptionReader(on: Queryable, workspace: string, call: string, participant: string) {
    await on.query("DELETE FROM rtc_caption_readers WHERE workspace_id = $1 AND call_id = $2 AND participant_id = $3", [workspace, call, participant]);
  },
  async captionPreferences(on: Queryable, workspace: string, call: string) {
    return (await on.query<CaptionPreferenceRow>("SELECT * FROM rtc_caption_preferences WHERE workspace_id = $1 AND call_id = $2 ORDER BY updated_at, participant_id", [workspace, call])).rows.map(captionPreferenceRow);
  },
  async captionPreference(on: Queryable, workspace: string, call: string, participant: string) {
    const row = (await on.query<CaptionPreferenceRow>("SELECT * FROM rtc_caption_preferences WHERE workspace_id = $1 AND call_id = $2 AND participant_id = $3", [workspace, call, participant])).rows[0];
    return row && captionPreferenceRow(row);
  },
  async putCaptionPreference(on: Queryable, entry: CaptionPreferenceRecord) {
    await on.query(`INSERT INTO rtc_caption_preferences (${captionPreferenceColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (workspace_id, call_id, participant_id) DO UPDATE SET ${captionPreferenceUpdate}`, captionPreferenceValues(entry));
  },
  async captionTranslation(on: Queryable, workspace: string, call: string, captionId: string, targetLanguage: string) {
    const row = (await on.query<CaptionTranslationRow>("SELECT * FROM rtc_caption_translations WHERE workspace_id = $1 AND call_id = $2 AND caption_id = $3 AND target_language = $4", [workspace, call, captionId, targetLanguage])).rows[0];
    return row && captionTranslationRow(row);
  },
  async putCaptionTranslation(on: Queryable, entry: CaptionTranslationRecord) {
    await on.query(`INSERT INTO rtc_caption_translations (${captionTranslationColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (workspace_id, call_id, caption_id, target_language) DO UPDATE SET ${captionTranslationUpdate}`, captionTranslationValues(entry));
  },
  async listening(on: Queryable, workspace: string, call: string) {
    return (await on.query<ListeningRow>("SELECT * FROM rtc_listening WHERE workspace_id = $1 AND call_id = $2 ORDER BY since, participant_id", [workspace, call])).rows.map(listeningRow);
  },
  async putListening(on: Queryable, entry: ListeningRecord) {
    await on.query(`INSERT INTO rtc_listening (${listeningColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (workspace_id, call_id, participant_id) DO UPDATE SET ${listeningUpdate}`, listeningValues(entry));
  },
  async removeListening(on: Queryable, workspace: string, call: string, participant: string) {
    await on.query("DELETE FROM rtc_listening WHERE workspace_id = $1 AND call_id = $2 AND participant_id = $3", [workspace, call, participant]);
  },
  async captions(on: Queryable, workspace: string, call: string, after: number, limit: number, since = 0) {
    return (await on.query<CaptionRow>("SELECT * FROM rtc_captions WHERE workspace_id = $1 AND call_id = $2 AND position > $3 AND start_at >= $4 ORDER BY position LIMIT $5",
      [workspace, call, after, since, limit])).rows.map(captionRow);
  },
  async caption(on: Queryable, workspace: string, call: string, id: string) {
    const row = (await on.query<CaptionRow>("SELECT * FROM rtc_captions WHERE workspace_id = $1 AND call_id = $2 AND id = $3", [workspace, call, id])).rows[0];
    return row && captionRow(row);
  },
  async lastCaptionPosition(on: Queryable, workspace: string, call: string) {
    return Number((await on.query<{ position: string | number }>("SELECT COALESCE(MAX(position), 0) AS position FROM rtc_captions WHERE workspace_id = $1 AND call_id = $2", [workspace, call])).rows[0].position);
  },
  async putCaption(on: Queryable, entry: CaptionRecord) {
    await on.query(`INSERT INTO rtc_captions (${captionColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, captionValues(entry));
  },
  async putVoiceUtterance(on: Queryable, entry: VoiceUtteranceRecord) {
    await on.query(`INSERT INTO rtc_voice_utterances (${voiceUtteranceColumns}) VALUES (${marks(16)}) ON CONFLICT (workspace_id, call_id, id) DO UPDATE SET ${voiceUtteranceUpdate}`, voiceUtteranceValues(entry));
  },
  async voiceUtterance(on: Queryable, workspace: string, call: string, id: string) {
    const row = (await on.query<VoiceUtteranceRow>("SELECT * FROM rtc_voice_utterances WHERE workspace_id = $1 AND call_id = $2 AND id = $3", [workspace, call, id])).rows[0];
    return row && voiceUtteranceRow(row);
  },
  async queuedVoiceUtterances(on: Queryable, workspace: string, call: string) {
    return (await on.query<VoiceUtteranceRow>("SELECT * FROM rtc_voice_utterances WHERE workspace_id = $1 AND call_id = $2 AND state = 'queued' ORDER BY created_at, id", [workspace, call])).rows.map(voiceUtteranceRow);
  },
  async forgetHearing(on: Queryable, workspace: string, call: string) {
    // End the call's hearing in one snapshot. A reader must never see only part of the cleanup.
    await on.query(`WITH translations AS (DELETE FROM rtc_caption_translations WHERE workspace_id = $1 AND call_id = $2),
      preferences AS (DELETE FROM rtc_caption_preferences WHERE workspace_id = $1 AND call_id = $2),
      captions AS (DELETE FROM rtc_captions WHERE workspace_id = $1 AND call_id = $2),
      readers AS (DELETE FROM rtc_caption_readers WHERE workspace_id = $1 AND call_id = $2),
      listening AS (DELETE FROM rtc_listening WHERE workspace_id = $1 AND call_id = $2)
      DELETE FROM rtc_voice_utterances WHERE workspace_id = $1 AND call_id = $2`, [workspace, call]);
  },
  async heardCallsOver(on: Queryable, limit: number) {
    return (await on.query<{ workspace_id: string; call_id: string }>(`SELECT DISTINCT h.workspace_id, h.call_id FROM (
        SELECT workspace_id, call_id FROM rtc_captions UNION SELECT workspace_id, call_id FROM rtc_caption_readers UNION SELECT workspace_id, call_id FROM rtc_caption_preferences UNION SELECT workspace_id, call_id FROM rtc_caption_translations UNION SELECT workspace_id, call_id FROM rtc_listening UNION SELECT workspace_id, call_id FROM rtc_voice_utterances) h
      JOIN rtc_calls c ON c.workspace_id = h.workspace_id AND c.id = h.call_id WHERE c.state IN ('ending', 'ended', 'failed') LIMIT $1`, [limit])).rows
      .map((row) => ({ workspace: row.workspace_id, call: row.call_id }));
  },
};

