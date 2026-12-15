import type { DriveOrganizePlan } from "@open-workspace/core/drive-ai";
import {
  defaultTeamDriveSettings, normalizeTeamDriveGovernance,
  type DrivePublishStatus, type DrivePublishSubmission, type TeamDrive, type TeamDriveMember, type TeamDriveRole,
} from "@open-workspace/core/team-drives";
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

const sharedDriveGovernanceAndPublish = (ts: "INTEGER" | "BIGINT") => `
  ALTER TABLE team_drives ADD COLUMN governance_json TEXT NOT NULL DEFAULT '{}';
  CREATE TABLE drive_publish_submissions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    source_file_id TEXT NOT NULL,
    source_file_name TEXT NOT NULL,
    source_revision ${ts} NOT NULL,
    target_drive_id TEXT NOT NULL,
    target_drive_name TEXT NOT NULL,
    target_folder_id TEXT,
    label_id TEXT,
    supersedes_file_id TEXT,
    published_file_id TEXT,
    submitter_id TEXT NOT NULL,
    submitter_name TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL CHECK (status IN ('waiting', 'approved', 'declined', 'cancelled')),
    required_approvals INTEGER NOT NULL DEFAULT 1,
    approved_count INTEGER NOT NULL DEFAULT 0,
    created_at ${ts} NOT NULL,
    updated_at ${ts} NOT NULL,
    decided_at ${ts},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX drive_publish_submissions_target ON drive_publish_submissions (workspace_id, target_drive_id, status);
  CREATE INDEX drive_publish_submissions_request ON drive_publish_submissions (workspace_id, request_id);
`;

const publicLinks = `CREATE TABLE drive_public_links (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  details TEXT NOT NULL,
  PRIMARY KEY (workspace_id, file_id),
  FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
);`;

export const driveMigrations: Migration[] = [
  { id: 16, name: "team drives and their members", sqlite: teamDrives, postgres: teamDrives },
  { id: 282, name: "personal first-day file pairs", sqlite: firstDayFiles, postgres: firstDayFiles },
  { id: 283, name: "withdrawn personal first-day files", sqlite: firstDayWithdrawals, postgres: firstDayWithdrawals },
  { id: 291, name: "personal document copied from an exact minutes revision", sqlite: minutesDocuments, postgres: minutesDocuments },
  { id: 555, name: "drive AI organization preview plans (BP32)", sqlite: aiOrganizePlans("INTEGER"), postgres: aiOrganizePlans("BIGINT") },
  {
    id: 701,
    name: "shared drive governance policy and controlled publishing submissions",
    sqlite: sharedDriveGovernanceAndPublish("INTEGER"),
    postgres: sharedDriveGovernanceAndPublish("BIGINT"),
  },
  { id: 856, name: "revocable read-only Drive public links", sqlite: publicLinks, postgres: publicLinks },
];

export interface TeamDriveRow {
  drive_id: string;
  name: string;
  trashed_at: number | null;
  settings_json: string;
  locks_json: string;
  governance_json?: string | null;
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
  governance: normalizeTeamDriveGovernance(row.governance_json ? JSON.parse(row.governance_json) : undefined),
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

export interface PublishSubmissionRow {
  workspace_id: string;
  id: string;
  request_id: string;
  source_file_id: string;
  source_file_name: string;
  source_revision: number | string;
  target_drive_id: string;
  target_drive_name: string;
  target_folder_id: string | null;
  label_id: string | null;
  supersedes_file_id: string | null;
  published_file_id: string | null;
  submitter_id: string;
  submitter_name: string;
  note: string | null;
  status: DrivePublishStatus;
  required_approvals: number;
  approved_count: number;
  created_at: number | string;
  updated_at: number | string;
  decided_at: number | string | null;
}

export const publishSubmissionColumns = [
  "workspace_id", "id", "request_id", "source_file_id", "source_file_name", "source_revision",
  "target_drive_id", "target_drive_name", "target_folder_id", "label_id", "supersedes_file_id",
  "published_file_id", "submitter_id", "submitter_name", "note", "status", "required_approvals",
  "approved_count", "created_at", "updated_at", "decided_at",
] as const;

export const publishSubmissionValues = (submission: DrivePublishSubmission) => [
  submission.workspace,
  submission.id,
  submission.requestId,
  submission.sourceFileId,
  submission.sourceFileName,
  submission.sourceRevision,
  submission.targetDriveId,
  submission.targetDriveName,
  submission.targetFolderId ?? null,
  submission.labelId ?? null,
  submission.supersedesFileId ?? null,
  submission.publishedFileId ?? null,
  submission.submitterId,
  submission.submitterName,
  submission.note ?? null,
  submission.status,
  Math.max(1, submission.requiredApprovals),
  Math.max(0, submission.approvedCount),
  submission.createdAt,
  submission.updatedAt,
  submission.decidedAt ?? null,
];

export const publishSubmissionFromRow = (row: PublishSubmissionRow): DrivePublishSubmission => ({
  id: row.id,
  workspace: row.workspace_id,
  requestId: row.request_id,
  sourceFileId: row.source_file_id,
  sourceFileName: row.source_file_name,
  sourceRevision: Number(row.source_revision),
  targetDriveId: row.target_drive_id,
  targetDriveName: row.target_drive_name,
  ...(row.target_folder_id !== null ? { targetFolderId: row.target_folder_id } : {}),
  ...(row.label_id !== null ? { labelId: row.label_id } : {}),
  ...(row.supersedes_file_id !== null ? { supersedesFileId: row.supersedes_file_id } : {}),
  ...(row.published_file_id !== null ? { publishedFileId: row.published_file_id } : {}),
  submitterId: row.submitter_id,
  submitterName: row.submitter_name,
  ...(row.note !== null ? { note: row.note } : {}),
  status: row.status,
  requiredApprovals: Number(row.required_approvals),
  approvedCount: Number(row.approved_count),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  ...(row.decided_at !== null ? { decidedAt: Number(row.decided_at) } : {}),
});
