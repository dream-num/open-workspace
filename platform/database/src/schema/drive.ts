import type { DriveOrganizePlan } from "@open-workspace/core/drive-ai";
import { defaultTeamDriveSettings, type TeamDrive, type TeamDriveMember, type TeamDriveRole } from "@open-workspace/core/team-drives";
import type { StoredOrganizePlan, StoredTeamDrive } from "@open-workspace/drive-server/repository";
import type { Migration } from "./migration.ts";

// A project keeps its catalog row and id. Membership and policy belong to the organization's Drive.
// The stored owner is the creator unless an administrator handed the project over before this migration.
const teamDrives = `
  CREATE TABLE team_drives (
    workspace_id TEXT NOT NULL,
    drive_id TEXT NOT NULL,
    settings_json TEXT NOT NULL DEFAULT '{}',
    locks_json TEXT NOT NULL DEFAULT '{}',
    settings_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, drive_id),
    FOREIGN KEY (workspace_id, drive_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE team_drive_members (
    workspace_id TEXT NOT NULL,
    drive_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT CHECK (role IN ('viewer', 'commenter', 'contributor', 'contentManager', 'manager')),
    PRIMARY KEY (workspace_id, drive_id, user_id),
    FOREIGN KEY (workspace_id, drive_id) REFERENCES team_drives (workspace_id, drive_id) ON DELETE CASCADE
  );
  INSERT INTO team_drives (workspace_id, drive_id)
    SELECT workspace_id, id FROM files WHERE kind = 'project' AND parent_id IS NULL;
  INSERT INTO team_drive_members (workspace_id, drive_id, user_id, role)
    SELECT workspace_id, id, owner, 'manager' FROM files WHERE kind = 'project' AND parent_id IS NULL;
`;

// File ids survive deletion so a later visit cannot silently replace someone's sample.
const firstDayFiles = `CREATE TABLE drive_first_day_files (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, guide TEXT NOT NULL UNIQUE, checklist TEXT NOT NULL UNIQUE,
  PRIMARY KEY (workspace_id, user_id)
);`;

// Also records a withdrawal before either native file exists. A pair from migration 282 stays active until withdrawn.
const firstDayWithdrawals = `CREATE TABLE drive_first_day_withdrawals (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, PRIMARY KEY (workspace_id, user_id)
);`;

const minutesDocuments = `CREATE TABLE drive_minutes_documents (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, user_id TEXT NOT NULL, summary_id TEXT NOT NULL, revision INTEGER NOT NULL,
  file_id TEXT NOT NULL UNIQUE, PRIMARY KEY (workspace_id, user_id, summary_id, revision)
);`;

const aiOrganizePlans = (ts: "INTEGER" | "BIGINT") => `
  CREATE TABLE drive_ai_organize_plans (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'cancelled')),
    plan_json TEXT NOT NULL,
    created_at ${ts} NOT NULL,
    expires_at ${ts} NOT NULL,
    applied_at ${ts},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX drive_ai_organize_plans_user ON drive_ai_organize_plans (workspace_id, user_id, created_at);
`;

export const driveMigrations: Migration[] = [
  { id: 16, name: "team drives and their members", sqlite: teamDrives, postgres: teamDrives },
  { id: 282, name: "personal first-day file pairs", sqlite: firstDayFiles, postgres: firstDayFiles },
  { id: 283, name: "withdrawn personal first-day files", sqlite: firstDayWithdrawals, postgres: firstDayWithdrawals },
  { id: 291, name: "personal document copied from an exact minutes revision", sqlite: minutesDocuments, postgres: minutesDocuments },
  { id: 555, name: "drive AI organization preview plans (BP32)", sqlite: aiOrganizePlans("INTEGER"), postgres: aiOrganizePlans("BIGINT") },
];

export interface TeamDriveRow {
  drive_id: string;
  name: string;
  trashed_at: number | null;
  settings_json: string;
  locks_json: string;
  settings_version: number;
  role: TeamDriveRole | null;
  user_id: string | null;
}

export const teamDriveRow = (row: TeamDriveRow): StoredTeamDrive => ({
  id: row.drive_id,
  name: row.name,
  trashedAt: row.trashed_at ?? undefined,
  settings: { ...defaultTeamDriveSettings, ...JSON.parse(row.settings_json) as Partial<TeamDrive["settings"]> },
  settingsVersion: row.settings_version,
  locks: JSON.parse(row.locks_json) as TeamDrive["locks"],
  ...(row.role ? { role: row.role } : {}),
  removed: row.user_id !== null && row.role === null,
});

export type TeamDriveMemberRow = Omit<TeamDriveMember, "name"> & { name: string | null };
export const teamDriveMember = ({ userId, role, name }: TeamDriveMemberRow): TeamDriveMember =>
  ({ userId, role, ...(name ? { name } : {}) });

export interface OrganizePlanRow {
  id: string;
  user_id: string;
  status: "pending" | "applied" | "cancelled";
  plan_json: string;
  created_at: number | string;
  expires_at: number | string;
  applied_at: number | string | null;
}

export const organizePlanFromRow = (row: OrganizePlanRow): StoredOrganizePlan => ({
  id: row.id,
  userId: row.user_id,
  status: row.status,
  plan: JSON.parse(row.plan_json) as DriveOrganizePlan,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  ...(row.applied_at !== null && row.applied_at !== undefined ? { appliedAt: Number(row.applied_at) } : {}),
});
