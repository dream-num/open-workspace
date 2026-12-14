import type { AttendanceInterval, RtcHearingRepository, RtcRepository } from "@open-workspace/rtc-server/repository";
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
  callAgentColumns, callAgentRow, callAgentUpdate, callAgentValues, voiceSessionColumns, voiceSessionRow, voiceSessionUpdate, voiceSessionValues,
  type BindingRow, type CallAgentRow, type CallRow, type EndpointRow, type InvitationRow, type MediaObjectRow, type ParticipantRow, type VoiceSessionRow,
} from "../schema/rtc.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");

export function sqliteRtc(database: SqliteDatabase): RtcRepository {
  const sql = (text: string) => database.prepare(text);
  const hearing = sqliteHearing(database);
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
  const putParticipant = sql(`INSERT INTO rtc_participants (${participantColumns}) VALUES (${marks(16)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${participantUpdate}`);
  const endpoints = sql("SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND call_id = ? ORDER BY created_at, id");
  const participantEndpoints = sql("SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND call_id = ? AND participant_id = ? ORDER BY created_at, id");
  const occupiedSeats = sql("SELECT COUNT(DISTINCT participant_id) AS seats FROM rtc_endpoints WHERE workspace_id = ? AND call_id = ? AND state <> 'left'");
  const endpoint = sql("SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND id = ?");
  const putEndpoint = sql(`INSERT INTO rtc_endpoints (${endpointColumns}) VALUES (${marks(14)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${endpointUpdate}`);
  const binding = sql("SELECT * FROM rtc_room_bindings WHERE workspace_id = ? AND call_id = ?");
  const renewBinding = sql(`UPDATE rtc_room_bindings SET lease_expires_at = max(lease_expires_at, ?), updated_at = max(updated_at, ?)
    WHERE workspace_id = ? AND call_id = ? AND media_epoch = ? AND operation_id = ? AND state = 'ready'`);
  const reconnectingRooms = sql(reconnectingRoomsSql("?", "?"));
  const putBinding = sql(`INSERT INTO rtc_room_bindings (${bindingColumns}) VALUES (${marks(13)}) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${bindingUpdate}`);
  const mediaObject = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND id = ?");
  const openMediaObjects = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND state <> 'closed' ORDER BY created_at, id");
  const endpointMedia = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND endpoint_id = ? AND state <> 'closed' ORDER BY created_at, id");
  const sessionMedia = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND (endpoint_id = ? OR kind = 'producer') AND state <> 'closed' ORDER BY created_at, id");
  const mediaObjectsSince = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND version > ? ORDER BY version, created_at, id");
  const mediaObjectByOperation = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND endpoint_id = ? AND operation_id = ?");
  const mediaObjectByHandle = sql("SELECT * FROM rtc_media_objects WHERE workspace_id = ? AND call_id = ? AND handle = ?");
  const putMediaObject = sql(`INSERT INTO rtc_media_objects (${mediaObjectColumns}) VALUES (${marks(21)}) ON CONFLICT (workspace_id, id) DO UPDATE SET ${mediaObjectUpdate}`);
  const one = <Row, Out>(row: unknown, read: (row: Row) => Out) => row === undefined ? undefined : read(row as Row);
  const callAgents = sql("SELECT * FROM rtc_call_agents WHERE workspace_id = ? AND call_id = ? ORDER BY joined_at, delegation_id");
  const callAgent = sql("SELECT * FROM rtc_call_agents WHERE workspace_id = ? AND call_id = ? AND delegation_id = ?");
  const putCallAgent = sql(`INSERT INTO rtc_call_agents (${callAgentColumns}) VALUES (${marks(17)}) ON CONFLICT (workspace_id, call_id, delegation_id) DO UPDATE SET ${callAgentUpdate}`);
  const voiceSession = sql("SELECT * FROM rtc_voice_sessions WHERE workspace_id = ? AND call_id = ?");
  const putVoiceSession = sql(`INSERT INTO rtc_voice_sessions (${voiceSessionColumns}) VALUES (${marks(10)}) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${voiceSessionUpdate}`);
  const openVoiceSessions = sql("SELECT * FROM rtc_voice_sessions WHERE state <> 'ended' ORDER BY updated_at, workspace_id, call_id LIMIT ?");
  const attendanceSetting = sql("SELECT enabled,version FROM rtc_attendance WHERE workspace_id=? AND call_id=?");
  const setAttendance = sql(`INSERT INTO rtc_attendance (workspace_id,call_id,enabled,version) VALUES (?,?,?,?)
    ON CONFLICT (workspace_id,call_id) DO UPDATE SET enabled=excluded.enabled,version=excluded.version`);
  const openAttendance = sql(`INSERT INTO rtc_attendance_intervals (workspace_id,call_id,id,endpoint_id,user_id,started_at)
    SELECT workspace_id,call_id,?,?,?,? FROM rtc_attendance WHERE workspace_id=? AND call_id=? AND enabled=1 ON CONFLICT DO NOTHING`);
  const closeIntervals = "UPDATE rtc_attendance_intervals SET ended_at=MAX(started_at,?) WHERE workspace_id=? AND call_id=? AND ended_at IS NULL";
  const closeAttendance = sql(closeIntervals), closeEndpointAttendance = sql(closeIntervals + " AND endpoint_id=?");
  const attendanceIntervals = sql(`SELECT i.user_id AS user,p.name,i.started_at AS started,i.ended_at AS ended,p.kind AS kind
    FROM rtc_attendance_intervals i JOIN rtc_participants p ON p.workspace_id=i.workspace_id AND p.call_id=i.call_id AND p.user_id=i.user_id
    WHERE i.workspace_id=? AND i.call_id=? AND i.ended_at IS NOT NULL ORDER BY i.user_id,i.started_at,i.ended_at`);
  return repositoryOf<RtcRepository>(database, {
    attendanceSetting: (ws, call) => {
      const row = attendanceSetting.get(ws, call) as { enabled: number; version: number } | undefined;
      return row && { enabled: !!row.enabled, version: row.version };
    },
    putAttendanceSetting: (ws, call, setting) => void setAttendance.run(ws, call, Number(setting.enabled), setting.version),
    openAttendance: (e, id, at) => void openAttendance.run(id, e.id, e.user, at, e.workspace, e.call),
    closeAttendance: (ws, call, at, endpoint) => {
      if (endpoint) closeEndpointAttendance.run(at, ws, call, endpoint);
      else closeAttendance.run(at, ws, call);
    },
    attendanceIntervals: (ws, call) => (attendanceIntervals.all(ws, call) as (AttendanceInterval & { kind: string })[])
      .map(({ kind, ...interval }) => ({ ...interval, ...(kind === "agent" && { agent: true }) })),
    binding: (workspace, id) => one(binding.get(workspace, id), bindingRow),
    putBinding: (entry) => void putBinding.run(...bindingValues(entry)),
    renewBindings(bindings, expiresAt, at) {
      for (const b of bindings) renewBinding.run(expiresAt, at, b.workspace, b.call, b.mediaEpoch, b.operationId);
    },
    reconnectingRooms: (through, limit) => reconnectingRooms.all(through, limit) as { workspace: string; call: string }[],
    bindings: (states, limit) => (database.prepare(`SELECT * FROM rtc_room_bindings WHERE state IN (${marks(states.length)}) ORDER BY updated_at, workspace_id, call_id LIMIT ?`)
      .all(...states, limit) as BindingRow[]).map(bindingRow),
    mediaObject: (workspace, id) => one(mediaObject.get(workspace, id), mediaObjectRow),
    openMediaObjects: (workspace, id, scope) => {
      const rows = scope ? (scope.includeProducers ? sessionMedia : endpointMedia).all(workspace, id, scope.endpoint) : openMediaObjects.all(workspace, id);
      return (rows as MediaObjectRow[]).map(mediaObjectRow);
    },
    mediaObjectsSince: (workspace, id, version) => (mediaObjectsSince.all(workspace, id, version) as MediaObjectRow[]).map(mediaObjectRow),
    mediaObjectByOperation: (workspace, id, endpointId, operationId) => one(mediaObjectByOperation.get(workspace, id, endpointId, operationId), mediaObjectRow),
    mediaObjectByHandle: (workspace, id, handle) => one(mediaObjectByHandle.get(workspace, id, handle), mediaObjectRow),
    putMediaObject: (entry) => void putMediaObject.run(...mediaObjectValues(entry)),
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
    stageRoster(workspace, id, self, seats) {
      const rows = sql(stageParticipantsSql(() => "?")).all(workspace, id, self, workspace, id, seats, workspace, id) as ParticipantRow[];
      const devices = sql(`SELECT * FROM rtc_endpoints WHERE workspace_id = ? AND call_id = ? AND state <> 'left'
        AND participant_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`).all(workspace, id, JSON.stringify(rows.map(row => row.id))) as EndpointRow[];
      return { participants: rows.map(participantRow), endpoints: devices.map(endpointRow) };
    },
    participant: (workspace, id) => { const row = participant.get(workspace, id) as ParticipantRow | undefined; return row && participantRow(row); },
    participantOf: (workspace, id, user) => { const row = participantOf.get(workspace, id, user) as ParticipantRow | undefined; return row && participantRow(row); },
    putParticipant: (entry) => void putParticipant.run(...participantValues(entry)),
    endpoints: (workspace, id, participant) => {
      const rows = participant === undefined ? endpoints.all(workspace, id) : participantEndpoints.all(workspace, id, participant);
      return (rows as EndpointRow[]).map(endpointRow);
    },
    occupiedSeats: (workspace, id) => (occupiedSeats.get(workspace, id) as { seats: number }).seats,
    endpoint: (workspace, id) => { const row = endpoint.get(workspace, id) as EndpointRow | undefined; return row && endpointRow(row); },
    putEndpoint: (entry) => void putEndpoint.run(...endpointValues(entry)),
    callAgents: (workspace, id) => (callAgents.all(workspace, id) as CallAgentRow[]).map(callAgentRow),
    callAgent: (workspace, id, delegation) => one(callAgent.get(workspace, id, delegation), callAgentRow),
    putCallAgent: (entry) => void putCallAgent.run(...callAgentValues(entry)),
    voiceSession: (workspace, id) => one(voiceSession.get(workspace, id), voiceSessionRow),
    putVoiceSession: (entry) => void putVoiceSession.run(...voiceSessionValues(entry)),
    openVoiceSessions: (limit) => (openVoiceSessions.all(limit) as VoiceSessionRow[]).map(voiceSessionRow),
    readRules: (read) => withTransactionReads(database, read),
    ...hearing,
  });
}

/** A call's hearing (MA2): captions' readers, the agents that hear, and final captions while the call runs. */
function sqliteHearing(database: SqliteDatabase): { [K in keyof RtcHearingRepository]: (...input: Parameters<RtcHearingRepository[K]>) => Awaited<ReturnType<RtcHearingRepository[K]>> } {
  const sql = (text: string) => database.prepare(text);
  const readers = sql("SELECT * FROM rtc_caption_readers WHERE workspace_id = ? AND call_id = ? ORDER BY since, participant_id");
  const putReader = sql(`INSERT INTO rtc_caption_readers (${captionReaderColumns}) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, call_id, participant_id) DO NOTHING`);
  const removeReader = sql("DELETE FROM rtc_caption_readers WHERE workspace_id = ? AND call_id = ? AND participant_id = ?");
  const preferences = sql("SELECT * FROM rtc_caption_preferences WHERE workspace_id = ? AND call_id = ? ORDER BY updated_at, participant_id");
  const preference = sql("SELECT * FROM rtc_caption_preferences WHERE workspace_id = ? AND call_id = ? AND participant_id = ?");
  const putPreference = sql(`INSERT INTO rtc_caption_preferences (${captionPreferenceColumns}) VALUES (${marks(7)}) ON CONFLICT (workspace_id, call_id, participant_id) DO UPDATE SET ${captionPreferenceUpdate}`);
  const translation = sql("SELECT * FROM rtc_caption_translations WHERE workspace_id = ? AND call_id = ? AND caption_id = ? AND target_language = ?");
  const putTranslation = sql(`INSERT INTO rtc_caption_translations (${captionTranslationColumns}) VALUES (${marks(7)}) ON CONFLICT (workspace_id, call_id, caption_id, target_language) DO UPDATE SET ${captionTranslationUpdate}`);
  const listening = sql("SELECT * FROM rtc_listening WHERE workspace_id = ? AND call_id = ? ORDER BY since, participant_id");
  const putListening = sql(`INSERT INTO rtc_listening (${listeningColumns}) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, call_id, participant_id) DO UPDATE SET ${listeningUpdate}`);
  const removeListening = sql("DELETE FROM rtc_listening WHERE workspace_id = ? AND call_id = ? AND participant_id = ?");
  const captions = sql("SELECT * FROM rtc_captions WHERE workspace_id = ? AND call_id = ? AND position > ? AND start_at >= ? ORDER BY position LIMIT ?");
  const caption = sql("SELECT * FROM rtc_captions WHERE workspace_id = ? AND call_id = ? AND id = ?");
  const last = sql("SELECT COALESCE(MAX(position), 0) AS position FROM rtc_captions WHERE workspace_id = ? AND call_id = ?");
  const putCaption = sql(`INSERT INTO rtc_captions (${captionColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const putUtterance = sql(`INSERT INTO rtc_voice_utterances (${voiceUtteranceColumns}) VALUES (${marks(16)}) ON CONFLICT (workspace_id, call_id, id) DO UPDATE SET ${voiceUtteranceUpdate}`);
  const utterance = sql("SELECT * FROM rtc_voice_utterances WHERE workspace_id = ? AND call_id = ? AND id = ?");
  const queuedUtterances = sql("SELECT * FROM rtc_voice_utterances WHERE workspace_id = ? AND call_id = ? AND state = 'queued' ORDER BY created_at, id");
  const forget = ["rtc_caption_translations", "rtc_caption_preferences", "rtc_captions", "rtc_caption_readers", "rtc_listening", "rtc_voice_utterances"].map((table) => sql(`DELETE FROM ${table} WHERE workspace_id = ? AND call_id = ?`));
  const over = sql(`SELECT DISTINCT h.workspace_id, h.call_id FROM (
      SELECT workspace_id, call_id FROM rtc_captions UNION SELECT workspace_id, call_id FROM rtc_caption_readers UNION SELECT workspace_id, call_id FROM rtc_caption_preferences UNION SELECT workspace_id, call_id FROM rtc_caption_translations UNION SELECT workspace_id, call_id FROM rtc_listening UNION SELECT workspace_id, call_id FROM rtc_voice_utterances) h
    JOIN rtc_calls c ON c.workspace_id = h.workspace_id AND c.id = h.call_id WHERE c.state IN ('ending', 'ended', 'failed') LIMIT ?`);
  return {
    captionReaders: (workspace, call) => (readers.all(workspace, call) as CaptionReaderRow[]).map(captionReaderRow),
    putCaptionReader: (entry) => void putReader.run(...captionReaderValues(entry)),
    removeCaptionReader: (workspace, call, participant) => void removeReader.run(workspace, call, participant),
    captionPreferences: (workspace, call) => (preferences.all(workspace, call) as CaptionPreferenceRow[]).map(captionPreferenceRow),
    captionPreference: (workspace, call, participant) => { const row = preference.get(workspace, call, participant) as CaptionPreferenceRow | undefined; return row && captionPreferenceRow(row); },
    putCaptionPreference: (entry) => void putPreference.run(...captionPreferenceValues(entry)),
    captionTranslation: (workspace, call, captionId, targetLanguage) => { const row = translation.get(workspace, call, captionId, targetLanguage) as CaptionTranslationRow | undefined; return row && captionTranslationRow(row); },
    putCaptionTranslation: (entry) => void putTranslation.run(...captionTranslationValues(entry)),
    listening: (workspace, call) => (listening.all(workspace, call) as ListeningRow[]).map(listeningRow),
    putListening: (entry) => void putListening.run(...listeningValues(entry)),
    removeListening: (workspace, call, participant) => void removeListening.run(workspace, call, participant),
    captions: (workspace, call, after, limit, since = 0) => (captions.all(workspace, call, after, since, limit) as CaptionRow[]).map(captionRow),
    caption: (workspace, call, id) => { const row = caption.get(workspace, call, id) as CaptionRow | undefined; return row && captionRow(row); },
    lastCaptionPosition: (workspace, call) => Number((last.get(workspace, call) as { position: number }).position),
    putCaption: (entry) => void putCaption.run(...captionValues(entry)),
    putVoiceUtterance: (entry) => void putUtterance.run(...voiceUtteranceValues(entry)),
    voiceUtterance: (workspace, call, id) => { const row = utterance.get(workspace, call, id) as VoiceUtteranceRow | undefined; return row && voiceUtteranceRow(row); },
    queuedVoiceUtterances: (workspace, call) => (queuedUtterances.all(workspace, call) as VoiceUtteranceRow[]).map(voiceUtteranceRow),
    forgetHearing: (workspace, call) => { for (const statement of forget) statement.run(workspace, call); },
    heardCallsOver: (limit) => (over.all(limit) as { workspace_id: string; call_id: string }[]).map((row) => ({ workspace: row.workspace_id, call: row.call_id })),
  };
}

