import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  agentActColumns, agentActRow, agentActValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues, meetingColumns, meetingRow, meetingUpdate, meetingValues, messageRow, messageValues,
  type AgentActRow, type AgentAppointmentRow, type MeetingRow, type MessageRow,
} from "../schema/meet.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function sqliteMeet(database: SqliteDatabase): MeetRepository {
  const sql = (text: string) => database.prepare(text);
  const meeting = sql("SELECT * FROM meet_meetings WHERE workspace_id = ? AND id = ?");
  const byCode = sql("SELECT * FROM meet_meetings WHERE code = ?");
  const reserve = sql(`${insert} ON CONFLICT DO NOTHING`);
  const putMeeting = sql(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`);
  const meetingsOf = sql(`SELECT * FROM meet_meetings WHERE workspace_id = ? AND (host = ? OR EXISTS (SELECT 1 FROM json_each(cohosts) WHERE value = ?)
    OR EXISTS (SELECT 1 FROM json_each(invitees) WHERE value = ?)) ORDER BY created_at DESC, id DESC LIMIT ?`);
  const messages = sql("SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const putMessage = sql("INSERT INTO meet_messages (id, workspace_id, meeting_id, call_id, author, author_name, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const appointment = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");
  const appointmentOfCall = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND call_id = ? AND state = 'appointed'");
  const putAppointment = sql(`INSERT INTO meet_agent_appointments (${agentAppointmentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, meeting_id) DO UPDATE SET ${agentAppointmentUpdate}`);
  const removeAppointment = sql("DELETE FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");
  const putAct = sql(`INSERT INTO meet_agent_acts (${agentActColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`);
  const acts = sql("SELECT * FROM (SELECT * FROM meet_agent_acts WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  return repositoryOf<MeetRepository>(database, {
    agentAppointment: (workspace, id) => { const row = appointment.get(workspace, id) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    agentAppointmentOfCall: (workspace, call) => { const row = appointmentOfCall.get(workspace, call) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    putAgentAppointment: (entry) => void putAppointment.run(...agentAppointmentValues(entry)),
    removeAgentAppointment: (workspace, id) => void removeAppointment.run(workspace, id),
    putAgentAct: (entry) => void putAct.run(...agentActValues(entry)),
    agentActs: (workspace, call, limit) => (acts.all(workspace, call, limit) as AgentActRow[]).map(agentActRow),
    meeting: (workspace, id) => { const row = meeting.get(workspace, id) as MeetingRow | undefined; return row && meetingRow(row); },
    meetingByCode: (code) => { const row = byCode.get(code) as MeetingRow | undefined; return row && meetingRow(row); },
    insertMeeting: entry => reserve.run(...meetingValues(entry)).changes > 0,
    putMeeting: (entry) => void putMeeting.run(...meetingValues(entry)),
    meetingsOf: (workspace, user, limit) => (meetingsOf.all(workspace, user, user, user, limit) as MeetingRow[]).map(meetingRow),
    messages: (workspace, call, limit) => (messages.all(workspace, call, limit) as MessageRow[]).map(messageRow),
    putMessage: (entry) => void putMessage.run(...messageValues(entry)),
  }, { readJoins: ["meeting", "meetingByCode"], joinMethods: ["insertMeeting"] });
}
