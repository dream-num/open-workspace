import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  agendaColumns, agendaRow, agendaUpdate, agendaValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageRow, messageValues,
  type AgendaRow, type AgentAppointmentRow, type MeetingRow, type MessageRow,
} from "../schema/meet.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`;

export function postgresMeet(database: PostgresDatabase): MeetRepository {
  return repositoryOf<MeetRepository>(database, {
    meeting: async (on, workspace, id) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && meetingRow(row); },
    meetingByCode: async (on, code) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE code = $1", [code])).rows[0]; return row && meetingRow(row); },
    insertMeeting: async (on, entry) => Boolean((await on.query(`${insert} ON CONFLICT DO NOTHING`, meetingValues(entry))).rowCount),
    async putMeeting(on, entry) {
      await on.query(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`, meetingValues(entry));
    },
    meetingsOf: async (on, workspace, user, limit) => (await on.query<MeetingRow>(`SELECT * FROM meet_meetings WHERE workspace_id = $1
      AND (host = $2 OR cohosts::jsonb ? $2 OR invitees::jsonb ? $2) ORDER BY created_at DESC, id DESC LIMIT $3`, [workspace, user, limit])).rows.map(meetingRow),
    messages: async (on, workspace, call, limit) => (await on.query<MessageRow>(`SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = $1 AND call_id = $2
      ORDER BY at DESC, id DESC LIMIT $3) latest ORDER BY at, id`, [workspace, call, limit])).rows.map(messageRow),
    agentAppointment: async (on, workspace, id) => {
      const row = (await on.query<AgentAppointmentRow>("SELECT * FROM meet_agent_appointments WHERE workspace_id = $1 AND meeting_id = $2", [workspace, id])).rows[0];
      return row && agentAppointmentRow(row);
    },
    agentAppointmentOfCall: async (on, workspace, call) => {
      const row = (await on.query<AgentAppointmentRow>("SELECT * FROM meet_agent_appointments WHERE workspace_id = $1 AND call_id = $2 AND state = 'appointed'", [workspace, call])).rows[0];
      return row && agentAppointmentRow(row);
    },
    async putAgentAppointment(on, entry) {
      await on.query(`INSERT INTO meet_agent_appointments (${agentAppointmentColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (workspace_id, meeting_id) DO UPDATE SET ${agentAppointmentUpdate}`, agentAppointmentValues(entry));
    },
    async removeAgentAppointment(on, workspace, id) {
      await on.query("DELETE FROM meet_agent_appointments WHERE workspace_id = $1 AND meeting_id = $2", [workspace, id]);
    },
    agenda: async (on, workspace, scopeKey) => {
      const row = (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND scope_key = $2", [workspace, scopeKey])).rows[0];
      return row && agendaRow(row);
    },
    agendaByCall: async (on, workspace, call) => {
      const row = (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND call_id = $2", [workspace, call])).rows[0];
      return row && agendaRow(row);
    },
    previousCallAgenda: async (on, workspace, meetingId, excludeCall) => {
      const row = excludeCall !== undefined
        ? (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND meeting_id = $2 AND call_id IS NOT NULL AND call_id <> $3 ORDER BY updated_at DESC, revision DESC LIMIT 1", [workspace, meetingId, excludeCall])).rows[0]
        : (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND meeting_id = $2 AND call_id IS NOT NULL ORDER BY updated_at DESC, revision DESC LIMIT 1", [workspace, meetingId])).rows[0];
      return row && agendaRow(row);
    },
    async putAgenda(on, scopeKey, entry) {
      await on.query(`INSERT INTO meet_agendas (${agendaColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, scope_key) DO UPDATE SET ${agendaUpdate}`, agendaValues(scopeKey, entry));
    },
    async putMessage(on, entry) {
      await on.query("INSERT INTO meet_messages (id, workspace_id, meeting_id, call_id, author, author_name, body, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", messageValues(entry));
    },
  }, { lock: "meet", readJoins: ["meeting", "meetingByCode"], joinMethods: ["insertMeeting"] });
}
