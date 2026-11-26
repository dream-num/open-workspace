import { WorkspaceError } from "@open-workspace/core/errors";
import type { PlatformSchedule } from "@open-workspace/core/chat-platform-schedules";

export interface ScheduleRow {
  id: string; installation_id: string; conversation: string; source_id: string; service_account: string; schedule: string;
}

export const scheduleOf = (row: ScheduleRow) => ({
  id: row.id, installationId: row.installation_id, conversation: row.conversation, kind: "weekly_report" as const,
  sourceId: row.source_id, serviceAccount: row.service_account, schedule: JSON.parse(row.schedule) as PlatformSchedule["schedule"],
});

export function scheduleParameters(org: string, row: PlatformSchedule, next: string) {
  if (!("sourceId" in row) || typeof row.sourceId !== "string" || !row.sourceId.trim()) {
    throw new WorkspaceError("invalid_input", "A weekly report needs a source folder or shared drive.");
  }
  return [row.id, row.conversation, row.sourceId, JSON.stringify(row.schedule), next, org, row.installationId, row.serviceAccount];
}

export function scheduleStatements(p: (index: number) => string) {
  const installation = `workspace_id = ${p(1)} AND installation_id = ${p(2)}`;
  const key = `${installation} AND id = ${p(3)}`;
  return {
    add: `INSERT INTO chat_platform_schedules (id, workspace_id, installation_id, service_account, conversation, source_id, schedule, next_at)
      SELECT ${p(1)}, i.workspace_id, i.id, s.id, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}
      FROM chat_platform_installations i JOIN service_accounts s ON s.workspace_id = i.workspace_id
      WHERE i.workspace_id = ${p(6)} AND i.id = ${p(7)} AND s.id = ${p(8)} AND s.state = 'active'`,
    list: `SELECT * FROM chat_platform_schedules WHERE ${installation} ORDER BY id`,
    get: `SELECT * FROM chat_platform_schedules WHERE ${key}`,
    advance: `UPDATE chat_platform_schedules SET next_at = ${p(1)} WHERE workspace_id = ${p(2)} AND installation_id = ${p(3)} AND id = ${p(4)} AND next_at = ${p(5)}`,
    remove: `DELETE FROM chat_platform_schedules WHERE ${key}`,
  };
}
