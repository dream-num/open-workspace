import type { AiCellProvenanceRecord, DocumentLocaleRecord, DocumentReviewRecord, ExportRecord, SpokenDocumentRecord, WorktreeRecord } from "@open-workspace/office-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The Office module's tables (modules/office, G6; GLB-035, GLB-036, GLB-041). A document's own locale, one row per
 * document, with its version and, for a document an import made, how the file was read, as JSON text. The context of
 * each export, one row per export task, as JSON text beside the columns it is found by: the document and the file
 * it made. The documents themselves are Drive's and the collaboration service's.
 */
const tables = (big: string) => `
  CREATE TABLE office_document_locales (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    content_language TEXT NOT NULL,
    calculation_locale TEXT NOT NULL,
    calculation_time_zone TEXT NOT NULL,
    origin TEXT NOT NULL,
    version INTEGER NOT NULL,
    imported TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, file_id)
  );
  CREATE TABLE office_exports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    file_id TEXT,
    record TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_exports_file ON office_exports (workspace_id, file_id);
`;

/** G6's one step: an addition. Documents made before it get their settings the first time they are read. */
export const officeMigration: Migration = {
  id: 176, name: "office: a document's own locale and the context of each export",
  sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053). A document's setting, one row per document that ever had it
 * changed, with the people who may merge as JSON text. The record of each worktree: the columns it is found by, the
 * document, its author and the task it belongs to, and who wrote, submitted, reviewed, merged or discarded it as JSON
 * text. A worktree's content is the Univer SDK's Worktree service's, not here.
 */
const reviewTable = (big: string) => `
  CREATE TABLE office_document_reviews (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    reviewers TEXT NOT NULL,
    version INTEGER NOT NULL,
    disabled_at ${big},
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, file_id)
  );
`;
const worktreeTable = (big: string) => `
  CREATE TABLE office_worktrees (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    state TEXT NOT NULL,
    author TEXT NOT NULL,
    scope TEXT NOT NULL,
    base_revision ${big} NOT NULL,
    record TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_worktrees_file ON office_worktrees (workspace_id, file_id, created_at);
`;
/** AP5's two steps, both additions: a document without a row has the setting off, and no worktree. */
export const officeReviewMigrations: Migration[] = [
  { id: 255, name: "office: a document's \"Agent changes need review\" setting", sqlite: reviewTable("INTEGER"), postgres: reviewTable("BIGINT") },
  { id: 256, name: "office: the record of a document's worktrees", sqlite: worktreeTable("INTEGER"), postgres: worktreeTable("BIGINT") },
];

const spokenTable = (big: string) => `
  CREATE TABLE office_spoken_documents (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    source_revision ${big} NOT NULL,
    media_type TEXT NOT NULL,
    sections TEXT NOT NULL,
    task_id TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_spoken_documents_source ON office_spoken_documents (workspace_id, source_id, created_at);
`;

/** BP19 step E (GEN-007): tracks generated spoken audio files and the source document revision each reads. */
export const officeSpokenMigration: Migration = {
  id: 347, name: "office: spoken audio versions of documents",
  sqlite: spokenTable("INTEGER"), postgres: spokenTable("BIGINT"),
};

const aiProvenanceTable = (big: string) => `
  CREATE TABLE office_ai_provenance (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    sheet_name TEXT NOT NULL,
    target_range TEXT NOT NULL,
    capability TEXT NOT NULL,
    source_revision ${big} NOT NULL,
    result_revision ${big} NOT NULL,
    cells TEXT NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_ai_provenance_file ON office_ai_provenance (workspace_id, file_id, created_at);
`;

/** BP28 (SAI-001): provenance of `=AI()` cell and batch range model evaluations on spreadsheets. */
export const officeAiProvenanceMigration: Migration = {
  id: 465, name: "office: AI cell evaluation provenance",
  sqlite: aiProvenanceTable("INTEGER"), postgres: aiProvenanceTable("BIGINT"),
};

export const officeTables = ["office_document_locales", "office_exports", "office_document_reviews", "office_worktrees", "office_spoken_documents", "office_ai_provenance"] as const;

export interface LocaleRow {
  workspace_id: string; file_id: string; content_language: string; calculation_locale: string; calculation_time_zone: string; origin: string;
  version: number | string; imported: string | null; created_at: number | string; created_by: string; updated_at: number | string; updated_by: string;
}
export const localeValues = (record: DocumentLocaleRecord) => [
  record.workspace, record.file, record.contentLanguage, record.calculationLocale, record.calculationTimeZone, record.origin, record.version,
  record.imported ? JSON.stringify(record.imported) : null, record.createdAt, record.createdBy, record.updatedAt, record.updatedBy,
];
export const localeRow = (row: LocaleRow): DocumentLocaleRecord => ({
  workspace: row.workspace_id, file: row.file_id, contentLanguage: row.content_language, calculationLocale: row.calculation_locale,
  calculationTimeZone: row.calculation_time_zone, origin: row.origin as DocumentLocaleRecord["origin"], version: Number(row.version),
  ...(row.imported !== null ? { imported: JSON.parse(row.imported) } : {}),
  createdAt: Number(row.created_at), createdBy: row.created_by, updatedAt: Number(row.updated_at), updatedBy: row.updated_by,
});

export interface ExportRow { workspace_id: string; id: string; source_id: string; file_id: string | null; record: string; asked_at: string }
export const exportValues = (record: ExportRecord) => {
  const { workspace, id, ...kept } = record;
  return [workspace, id, record.source, record.file, JSON.stringify(kept), record.askedAt];
};
export const exportRow = (row: ExportRow): ExportRecord => ({ ...JSON.parse(row.record), workspace: row.workspace_id, id: row.id, file: row.file_id });

export interface ReviewRow {
  workspace_id: string; file_id: string; enabled: number | string; reviewers: string; version: number | string;
  disabled_at: number | string | null; updated_at: number | string; updated_by: string;
}
export const reviewValues = (record: DocumentReviewRecord) => [
  record.workspace, record.file, record.enabled ? 1 : 0, JSON.stringify(record.reviewers), record.version, record.disabledAt ?? null, record.updatedAt, record.updatedBy,
];
export const reviewRow = (row: ReviewRow): DocumentReviewRecord => ({
  workspace: row.workspace_id, file: row.file_id, enabled: Number(row.enabled) === 1, reviewers: JSON.parse(row.reviewers), version: Number(row.version),
  ...(row.disabled_at !== null ? { disabledAt: Number(row.disabled_at) } : {}), updatedAt: Number(row.updated_at), updatedBy: row.updated_by,
});

export interface WorktreeRow {
  workspace_id: string; id: string; file_id: string; state: string; author: string; scope: string; base_revision: number | string; record: string;
  created_at: number | string; updated_at: number | string;
}
/** The steps and Part N metadata of a worktree, which are read whole and never searched, as JSON text. */
const stepsOf = ({ task, written, submitted, reviewed, merged, discarded, pendingChangeId, storageBytes, lastSyncedAt, remindedAt, siblingConflict, siblingConflictMessage, editedByPerson }: WorktreeRecord) =>
  JSON.stringify({ task, written, submitted, reviewed, merged, discarded, pendingChangeId, storageBytes, lastSyncedAt, remindedAt, siblingConflict, siblingConflictMessage, editedByPerson });
export const worktreeValues = (record: WorktreeRecord) => [
  record.workspace, record.id, record.file, record.state, record.author, record.scope, record.baseRevision, stepsOf(record), record.written.at, record.updatedAt,
];
/** What a change of state writes, before the keys it is found by. */
export const worktreeChange = (record: WorktreeRecord) => [record.state, stepsOf(record), record.updatedAt];
export const worktreeRow = (row: WorktreeRow): WorktreeRecord => ({
  ...JSON.parse(row.record), workspace: row.workspace_id, id: row.id, file: row.file_id, state: row.state as WorktreeRecord["state"],
  author: row.author, scope: row.scope, baseRevision: Number(row.base_revision), updatedAt: Number(row.updated_at),
});

export interface SpokenDocumentRow {
  workspace_id: string; id: string; source_id: string; file_id: string; source_revision: number | string;
  media_type: string; sections: string; task_id: string | null; created_at: number | string; created_by: string;
}
export const spokenDocumentValues = (record: SpokenDocumentRecord) => [
  record.workspace, record.id, record.source, record.file, record.sourceRevision,
  record.mediaType, JSON.stringify(record.sections), record.task ?? null, record.createdAt, record.createdBy,
];
export const spokenDocumentRow = (row: SpokenDocumentRow): SpokenDocumentRecord => ({
  workspace: row.workspace_id, id: row.id, source: row.source_id, file: row.file_id,
  sourceRevision: Number(row.source_revision), mediaType: row.media_type,
  sections: JSON.parse(row.sections), ...(row.task_id !== null ? { task: row.task_id } : {}),
  createdAt: Number(row.created_at), createdBy: row.created_by,
});

export interface AiProvenanceRow {
  workspace_id: string; id: string; file_id: string; sheet_name: string; target_range: string; capability: string;
  source_revision: number | string; result_revision: number | string; cells: string; created_at: number | string; created_by: string;
}
export const aiProvenanceValues = (record: AiCellProvenanceRecord) => [
  record.workspace, record.id, record.file, record.sheet, record.targetRange, record.capability,
  record.sourceRevision, record.resultRevision, JSON.stringify(record.cells), record.createdAt, record.createdBy,
];
export const aiProvenanceRow = (row: AiProvenanceRow): AiCellProvenanceRecord => ({
  workspace: row.workspace_id, id: row.id, file: row.file_id, sheet: row.sheet_name, targetRange: row.target_range,
  capability: row.capability, sourceRevision: Number(row.source_revision), resultRevision: Number(row.result_revision),
  cells: JSON.parse(row.cells), createdAt: Number(row.created_at), createdBy: row.created_by,
});
