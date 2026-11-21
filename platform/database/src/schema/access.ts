import type { Subject } from "@open-workspace/core/access";
import type { GrantRow, SettingRow } from "@open-workspace/authorization-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Sharing (W5): the grants on resources and their settings (modules/authorization), and each person's own marks on
 * a file, its star and when they last opened it, which until now were the file's because a file was one person's.
 */

const tables = (big: string) => `
  CREATE TABLE grants (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    role TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, resource_type, resource_id, subject_kind, subject_id)
  );
  CREATE INDEX grants_subject ON grants (workspace_id, resource_type, subject_kind, subject_id);
  CREATE TABLE resource_settings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at ${big} NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, resource_type, resource_id, key)
  );
  CREATE TABLE file_marks (
    workspace_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    starred INTEGER NOT NULL DEFAULT 0,
    opened_at ${big},
    PRIMARY KEY (workspace_id, file_id, user_id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  INSERT INTO file_marks (workspace_id, file_id, user_id, starred, opened_at)
    SELECT workspace_id, id, owner, starred, opened_at FROM files WHERE starred <> 0 OR opened_at IS NOT NULL;
  UPDATE files SET starred = 0, opened_at = NULL;
`;

export const accessMigrations: Migration[] = [{ id: 10, name: "grants, settings and each person's marks", sqlite: tables("INTEGER"), postgres: tables("BIGINT") }];

// "members" names no one in particular; its id is empty, so that the key stays one row.
export const subjectColumns = (subject: Subject) => [subject.kind, subject.kind === "members" ? "" : subject.id];
export const subjectOf = (kind: string, id: string): Subject => kind === "members" ? { kind: "members" } : { kind: kind as "user" | "group", id };

export interface GrantDbRow { resource_type: string; resource_id: string; subject_kind: string; subject_id: string; role: string; granted_by: string; granted_at: number }
export const grantRow = (row: GrantDbRow): GrantRow => ({
  type: row.resource_type, resource: row.resource_id, subject: subjectOf(row.subject_kind, row.subject_id), role: row.role as GrantRow["role"],
  grantedBy: row.granted_by, grantedAt: row.granted_at,
});
export interface SettingDbRow { resource_type: string; resource_id: string; key: string; value: string; changed_by: string; changed_at: number; version: number }
export const settingRow = (row: SettingDbRow): SettingRow => ({
  type: row.resource_type, resource: row.resource_id, key: row.key as SettingRow["key"], value: row.value as SettingRow["value"],
  changedBy: row.changed_by, changedAt: row.changed_at, version: row.version,
});
