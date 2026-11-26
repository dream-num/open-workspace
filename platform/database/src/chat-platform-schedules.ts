import type { PlatformSchedule } from "@open-workspace/core/chat-platform-schedules";

export interface ScheduleRow {
  id: string; installation_id: string; conversation: string; service_account: string; schedule: string;
}

export const scheduleOf = (row: ScheduleRow): PlatformSchedule => ({
  id: row.id, installationId: row.installation_id, conversation: row.conversation, kind: "weekly_report",
  serviceAccount: row.service_account, schedule: JSON.parse(row.schedule),
});

export function scheduleStatements(p: (index: number) => string) {
  const installation = `workspace_id = ${p(1)} AND installation_id = ${p(2)}`;
  const key = `${installation} AND id = ${p(3)}`;
  return {
    add: `INSERT INTO chat_platform_schedules (id, workspace_id, installation_id, service_account, conversation, schedule, next_at)
      SELECT ${p(1)}, i.workspace_id, i.id, s.id, ${p(2)}, ${p(3)}, ${p(4)}
      FROM chat_platform_installations i JOIN service_accounts s ON s.workspace_id = i.workspace_id
      WHERE i.workspace_id = ${p(5)} AND i.id = ${p(6)} AND s.id = ${p(7)} AND s.state = 'active'`,
    list: `SELECT * FROM chat_platform_schedules WHERE ${installation} ORDER BY id`,
    get: `SELECT * FROM chat_platform_schedules WHERE ${key}`,
    advance: `UPDATE chat_platform_schedules SET next_at = ${p(1)} WHERE workspace_id = ${p(2)} AND installation_id = ${p(3)} AND id = ${p(4)} AND next_at = ${p(5)}`,
    remove: `DELETE FROM chat_platform_schedules WHERE ${key}`,
  };
}
