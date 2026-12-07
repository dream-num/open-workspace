import {
  normalizeStyles,
  type AiContentKind,
  type AiDisclosurePolicy,
  type AiDisclosureRecord,
  type AiDisclosureStyleConfig,
  type AiDisclosureUserPreferences,
  type AiProvenanceStandard,
  type AiSourceOrigin,
  type AiTextMark,
} from "@open-workspace/core/ai-disclosure";
import type { Migration } from "./migration.ts";

/*
 * BP65: Supplementary Requirement W — Marking & Disclosing AI-Generated Content.
 * Migrations 675-676 ONLY, strictly additive.
 * Every table carries ON DELETE CASCADE from `workspaces(id)`.
 * Privacy invariant (W.3): `models_ai_disclosure_records` and `models_ai_text_marks`
 * have NO `user_id` column and NO per-person index.
 */

const migration675 = (big: string) => `
  CREATE TABLE models_ai_disclosure_policies (
    workspace_id TEXT NOT NULL PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    explicit_enabled INTEGER NOT NULL DEFAULT 1,
    implicit_enabled INTEGER NOT NULL DEFAULT 1,
    interaction_enabled INTEGER NOT NULL DEFAULT 1,
    styles_json TEXT NOT NULL,
    service_provider_code TEXT,
    updated_at ${big} NOT NULL,
    updated_by TEXT
  );

  CREATE TABLE models_ai_disclosure_user_prefs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    hide_badges_own_view INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
`;

const migration676 = (big: string) => `
  CREATE TABLE models_ai_disclosure_records (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    content_kind TEXT NOT NULL CHECK (content_kind IN ('media', 'audio', 'text', 'published', 'interaction')),
    model_use TEXT NOT NULL,
    standards_json TEXT NOT NULL,
    human_edited INTEGER NOT NULL DEFAULT 0,
    source_origin TEXT NOT NULL CHECK (source_origin IN ('generated', 'uploaded', 'exported')),
    explicit_label TEXT,
    service_provider_code TEXT,
    details_json TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_ai_disclosure_records_resource ON models_ai_disclosure_records (workspace_id, resource_type, resource_id, created_at DESC);
  CREATE INDEX models_ai_disclosure_records_use ON models_ai_disclosure_records (workspace_id, model_use, created_at DESC);
  CREATE INDEX models_ai_disclosure_records_created ON models_ai_disclosure_records (workspace_id, created_at DESC);

  CREATE TABLE models_ai_text_marks (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    block_key TEXT NOT NULL,
    excerpt TEXT,
    model_use TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    human_edited INTEGER NOT NULL DEFAULT 0,
    human_edited_at TEXT,
    revision INTEGER,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_ai_text_marks_file ON models_ai_text_marks (workspace_id, file_id, created_at DESC);
`;

export const aiDisclosureMigrations: readonly Migration[] = [
  {
    id: 675,
    name: "organization AI disclosure policies and per-user own-view badge preferences",
    sqlite: migration675("INTEGER"),
    postgres: migration675("BIGINT"),
  },
  {
    id: 676,
    name: "privacy-safe AI content provenance disclosure records and editor AI text marks",
    sqlite: migration676("INTEGER"),
    postgres: migration676("BIGINT"),
  },
];

export const aiDisclosureTables = [
  "models_ai_disclosure_policies",
  "models_ai_disclosure_user_prefs",
  "models_ai_disclosure_records",
  "models_ai_text_marks",
] as const;

/* ---- Row Types & Mappers ---- */

export interface AiDisclosurePolicyRow {
  workspace_id: string;
  explicit_enabled: number;
  implicit_enabled: number;
  interaction_enabled: number;
  styles_json: string;
  service_provider_code: string | null;
  updated_at: number | string;
  updated_by: string | null;
}

export interface AiDisclosureUserPrefsRow {
  workspace_id: string;
  user_id: string;
  hide_badges_own_view: number;
  updated_at: number | string;
}

export interface AiDisclosureRecordRow {
  workspace_id: string;
  id: string;
  resource_type: string;
  resource_id: string;
  content_kind: string;
  model_use: string;
  standards_json: string;
  human_edited: number;
  source_origin: string;
  explicit_label: string | null;
  service_provider_code: string | null;
  details_json: string | null;
  created_at: number | string;
  updated_at: number | string;
}

export interface AiTextMarkRow {
  workspace_id: string;
  id: string;
  file_id: string;
  block_key: string;
  excerpt: string | null;
  model_use: string;
  generated_at: string;
  human_edited: number;
  human_edited_at: string | null;
  revision: number | null;
  created_at: number | string;
  updated_at: number | string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function aiDisclosurePolicyFromRow(row: AiDisclosurePolicyRow): AiDisclosurePolicy {
  const styles = parseJson<Partial<Record<AiContentKind, Partial<AiDisclosureStyleConfig>>>>(row.styles_json, {});
  return {
    workspace: row.workspace_id,
    explicitEnabled: Boolean(row.explicit_enabled),
    implicitEnabled: Boolean(row.implicit_enabled),
    interactionEnabled: Boolean(row.interaction_enabled),
    styles: normalizeStyles(styles),
    ...(row.service_provider_code ? { serviceProviderCode: row.service_provider_code } : {}),
    updatedAt: Number(row.updated_at),
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
  };
}

export function aiDisclosurePolicyValues(policy: AiDisclosurePolicy): unknown[] {
  return [
    policy.workspace,
    policy.explicitEnabled ? 1 : 0,
    policy.implicitEnabled ? 1 : 0,
    policy.interactionEnabled ? 1 : 0,
    JSON.stringify(normalizeStyles(policy.styles)),
    policy.serviceProviderCode ?? null,
    policy.updatedAt,
    policy.updatedBy ?? null,
  ];
}

export function aiDisclosureUserPrefsFromRow(row: AiDisclosureUserPrefsRow): AiDisclosureUserPreferences {
  return {
    workspace: row.workspace_id,
    userId: row.user_id,
    hideBadgesOwnView: Boolean(row.hide_badges_own_view),
    updatedAt: Number(row.updated_at),
  };
}

export function aiDisclosureUserPrefsValues(prefs: AiDisclosureUserPreferences): unknown[] {
  return [prefs.workspace, prefs.userId, prefs.hideBadgesOwnView ? 1 : 0, prefs.updatedAt];
}

export function aiDisclosureRecordFromRow(row: AiDisclosureRecordRow): AiDisclosureRecord {
  const details = row.details_json ? parseJson<Record<string, unknown> | undefined>(row.details_json, undefined) : undefined;
  return {
    id: row.id,
    workspace: row.workspace_id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    contentKind: row.content_kind as AiContentKind,
    modelUse: row.model_use,
    standards: parseJson<AiProvenanceStandard[]>(row.standards_json, []),
    humanEdited: Boolean(row.human_edited),
    sourceOrigin: row.source_origin as AiSourceOrigin,
    ...(row.explicit_label ? { explicitLabel: row.explicit_label } : {}),
    ...(row.service_provider_code ? { serviceProviderCode: row.service_provider_code } : {}),
    ...(details ? { details } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function aiDisclosureRecordValues(record: AiDisclosureRecord): unknown[] {
  return [
    record.workspace,
    record.id,
    record.resourceType,
    record.resourceId,
    record.contentKind,
    record.modelUse,
    JSON.stringify(record.standards),
    record.humanEdited ? 1 : 0,
    record.sourceOrigin,
    record.explicitLabel ?? null,
    record.serviceProviderCode ?? null,
    record.details ? JSON.stringify(record.details) : null,
    record.createdAt,
    record.updatedAt,
  ];
}

export function aiTextMarkFromRow(row: AiTextMarkRow): AiTextMark {
  return {
    id: row.id,
    fileId: row.file_id,
    blockKey: row.block_key,
    ...(row.excerpt ? { excerpt: row.excerpt } : {}),
    modelUse: row.model_use,
    generatedAt: row.generated_at,
    humanEdited: Boolean(row.human_edited),
    ...(row.human_edited_at ? { humanEditedAt: row.human_edited_at } : {}),
    ...(row.revision !== null ? { revision: Number(row.revision) } : {}),
  };
}

export function aiTextMarkValues(workspace: string, mark: AiTextMark, timestamps: { createdAt: number; updatedAt: number }): unknown[] {
  return [
    workspace,
    mark.id,
    mark.fileId,
    mark.blockKey,
    mark.excerpt ?? null,
    mark.modelUse,
    mark.generatedAt,
    mark.humanEdited ? 1 : 0,
    mark.humanEditedAt ?? null,
    mark.revision ?? null,
    timestamps.createdAt,
    timestamps.updatedAt,
  ];
}
