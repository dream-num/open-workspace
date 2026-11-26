import type { Migration } from "./migration.ts";

const tables = `
  CREATE TABLE chat_platform_schedules (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    installation_id TEXT NOT NULL REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    conversation TEXT NOT NULL,
    source_id TEXT NOT NULL,
    service_account TEXT NOT NULL REFERENCES service_accounts(id) ON DELETE CASCADE,
    schedule TEXT NOT NULL,
    next_at TEXT NOT NULL
  );
  CREATE INDEX chat_platform_schedules_installation ON chat_platform_schedules(workspace_id, installation_id);
`;

export const platformSchedulesMigrations: Migration[] = [
  { id: 243, name: "identity: weekly reports for chat installations", sqlite: tables, postgres: tables },
];
export const platformSchedulesTables = ["chat_platform_schedules"];
