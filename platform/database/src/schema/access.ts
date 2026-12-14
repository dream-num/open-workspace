import type { Subject } from "@open-workspace/core/access";
import type { GrantRow, SettingRow } from "@open-workspace/authorization-server/repository";
import type { Part, PartLine } from "@open-workspace/core/parts";
import { authorizationRevisions } from "./authorization-revisions.ts";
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

// Administrators' values and locks on a resource's settings (W13). The lock is kept as JSON: its reason, who and when.
const administered = "ALTER TABLE resource_settings ADD COLUMN by_administrator INTEGER; ALTER TABLE resource_settings ADD COLUMN lock_json TEXT;";
/*
 * Protected places (EN2, decision 0044): a Team Drive, a folder or a file whose content opens only in approved
 * browsers, with its setting. One row per place; taking protection off removes it.
 */
const protectedPlaces = (big: string) => `
  CREATE TABLE protected_places (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    approvers TEXT NOT NULL,
    reverify_hours INTEGER NOT NULL,
    export_verify INTEGER NOT NULL,
    approval_days INTEGER NOT NULL,
    protected_by TEXT NOT NULL,
    protected_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, resource_type, resource_id)
  );
`;
export interface ProtectedPlaceDbRow {
  resource_type: string; resource_id: string; approvers: string; reverify_hours: number; export_verify: number | boolean; approval_days: number;
  protected_by: string; protected_at: number | string;
}
export const protectedPlaceRow = (row: ProtectedPlaceDbRow) => ({
  type: row.resource_type, id: row.resource_id, approvers: row.approvers as "administrators" | "managers", reverifyHours: Number(row.reverify_hours),
  exportVerify: Boolean(Number(row.export_verify)), approvalDays: Number(row.approval_days), by: row.protected_by, at: Number(row.protected_at),
});

/*
 * Parts of resources (PP1, decision 0095): a protected range, sheet, section or slide inside a document, with its
 * parent and its line. Who is named on a part is kept in `grants`, under the part's type. The content says which part
 * it is; `removed_at` says since when the content no longer holds it. A part goes with its organization here and with
 * its parent through the authorization service's `forget`, which deletes the part and its grants in one transaction.
 */
const resourceParts = (big: string) => `
  CREATE TABLE resource_parts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    part_type TEXT NOT NULL,
    id TEXT NOT NULL,
    parent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    line_json TEXT NOT NULL,
    detail_json TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at ${big} NOT NULL,
    version INTEGER NOT NULL,
    removed_at ${big},
    PRIMARY KEY (workspace_id, part_type, id)
  );
  CREATE INDEX resource_parts_parent ON resource_parts (workspace_id, part_type, parent_id);
`;
export interface PartDbRow {
  part_type: string; id: string; parent_id: string; kind: string; name: string; line_json: string; detail_json: string | null;
  created_by: string; created_at: number | string; changed_by: string; changed_at: number | string; version: number; removed_at: number | string | null;
}
export const partRow = (row: PartDbRow): Part => ({
  type: row.part_type, id: row.id, parent: row.parent_id, kind: row.kind, name: row.name, line: JSON.parse(row.line_json) as PartLine,
  ...(row.detail_json ? { detail: JSON.parse(row.detail_json) as Record<string, unknown> } : {}),
  createdBy: row.created_by, createdAt: Number(row.created_at), changedBy: row.changed_by, changedAt: Number(row.changed_at), version: Number(row.version),
  ...(row.removed_at !== null && row.removed_at !== undefined ? { removedAt: Number(row.removed_at) } : {}),
});
/** A part's columns after its organization, in the order of the table, with the version it is written at. */
export const partColumns = (part: Part, version: number) => [part.type, part.id, part.parent, part.kind, part.name, JSON.stringify(part.line),
  part.detail ? JSON.stringify(part.detail) : null, part.createdBy, part.createdAt, part.changedBy, part.changedAt, version, part.removedAt ?? null];

export const accessMigrations: Migration[] = [
  { id: 10, name: "grants, settings and each person's marks", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 13, name: "settings administrators set and lock", sqlite: administered, postgres: administered },
  { id: 197, name: "protected places", sqlite: protectedPlaces("INTEGER"), postgres: protectedPlaces("BIGINT") },
  { id: 841, name: "parts of resources", sqlite: resourceParts("INTEGER"), postgres: resourceParts("BIGINT") },
  authorizationRevisions,
];

// "members" names no one in particular; its id is empty, so that the key stays one row.
export const subjectColumns = (subject: Subject) => [subject.kind, subject.kind === "members" ? "" : subject.id];
export const subjectOf = (kind: string, id: string): Subject => kind === "members" ? { kind: "members" } : { kind: kind as "user" | "group", id };

export interface GrantDbRow { resource_type: string; resource_id: string; subject_kind: string; subject_id: string; role: string; granted_by: string; granted_at: number }
export const grantRow = (row: GrantDbRow): GrantRow => ({
  type: row.resource_type, resource: row.resource_id, subject: subjectOf(row.subject_kind, row.subject_id), role: row.role as GrantRow["role"],
  grantedBy: row.granted_by, grantedAt: row.granted_at,
});
export interface SettingDbRow {
  resource_type: string; resource_id: string; key: string; value: string; changed_by: string; changed_at: number; version: number;
  by_administrator: number | null; lock_json: string | null;
}
export const settingRow = (row: SettingDbRow): SettingRow => ({
  type: row.resource_type, resource: row.resource_id, key: row.key as SettingRow["key"], value: row.value as SettingRow["value"],
  changedBy: row.changed_by, changedAt: Number(row.changed_at), version: row.version,
  ...(row.by_administrator ? { byAdministrator: true } : {}), ...(row.lock_json ? { lock: JSON.parse(row.lock_json) as NonNullable<SettingRow["lock"]> } : {}),
});
/** What a setting row adds to its value: whether an administrator put it there, and its lock. */
export const administeredColumns = (setting: Omit<SettingRow, "version">) => [setting.byAdministrator ? 1 : null, setting.lock ? JSON.stringify(setting.lock) : null];
