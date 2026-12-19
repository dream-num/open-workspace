import type { DocumentLocaleRecord, OfficeRepository } from "@open-workspace/office-server/repository";
import { deploymentTemplates, hiddenStarter, type HiddenStarterRow, templateTypeFromRow, templateTypeValues, type LibraryTypeRow } from "../schema/document-management.ts";
import { orgTemplateColumns, orgTemplateEntryColumns, orgTemplateEntryFromRow, orgTemplateFromRow, orgTemplateValues, type OrgTemplateRow } from "../schema/document-management.ts";
import {
  aiProvenanceRow, aiProvenanceValues, exportRow, exportValues, localeRow, localeValues, reviewRow, reviewValues, spokenDocumentRow, spokenDocumentValues, worktreeChange, worktreeRow, worktreeValues,
  type AiProvenanceRow, type ExportRow, type LocaleRow, type ReviewRow, type SpokenDocumentRow, type WorktreeRow,
} from "../schema/office.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteOffice(database: SqliteDatabase): OfficeRepository {
  const sql = (text: string) => database.prepare(text);
  const locale = sql("SELECT * FROM office_document_locales WHERE workspace_id = ? AND file_id = ?");
  const fixLocale = sql(`INSERT INTO office_document_locales (workspace_id, file_id, content_language, calculation_locale, calculation_time_zone, origin, version,
    imported, created_at, created_by, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, file_id) DO NOTHING`);
  const updateLocale = sql(`UPDATE office_document_locales SET content_language = ?, calculation_locale = ?, calculation_time_zone = ?, version = ?,
    updated_at = ?, updated_by = ? WHERE workspace_id = ? AND file_id = ? AND version = ?`);
  const exported = sql("SELECT * FROM office_exports WHERE workspace_id = ? AND id = ?");
  const exportOf = sql("SELECT * FROM office_exports WHERE workspace_id = ? AND file_id = ?");
  const fixExport = sql("INSERT INTO office_exports (workspace_id, id, source_id, file_id, record, asked_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING");
  const setFile = sql("UPDATE office_exports SET file_id = ? WHERE workspace_id = ? AND id = ?");
  const review = sql("SELECT * FROM office_document_reviews WHERE workspace_id = ? AND file_id = ?");
  const addReview = sql(`INSERT INTO office_document_reviews (workspace_id, file_id, enabled, reviewers, version, disabled_at, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, file_id) DO NOTHING`);
  const updateReview = sql(`UPDATE office_document_reviews SET enabled = ?, reviewers = ?, version = ?, disabled_at = ?, updated_at = ?, updated_by = ?
    WHERE workspace_id = ? AND file_id = ? AND version = ?`);
  const worktree = sql("SELECT * FROM office_worktrees WHERE workspace_id = ? AND id = ?");
  const worktrees = sql("SELECT * FROM office_worktrees WHERE workspace_id = ? AND file_id = ? ORDER BY created_at DESC, id DESC");
  const openWorktree = sql("SELECT * FROM office_worktrees WHERE workspace_id = ? AND file_id = ? AND author = ? AND scope = ? AND state = 'written' ORDER BY created_at DESC LIMIT 1");
  const addWorktree = sql(`INSERT INTO office_worktrees (workspace_id, id, file_id, state, author, scope, base_revision, record, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const saveSpoken = sql(`INSERT INTO office_spoken_documents (workspace_id, id, source_id, file_id, source_revision, media_type, sections, task_id, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING`);
  const spokenById = sql("SELECT * FROM office_spoken_documents WHERE workspace_id = ? AND id = ?");
  const latestSpoken = sql("SELECT * FROM office_spoken_documents WHERE workspace_id = ? AND source_id = ? ORDER BY created_at DESC, id DESC LIMIT 1");
  const saveProvenance = sql(`INSERT INTO office_ai_provenance (workspace_id, id, file_id, sheet_name, target_range, capability, source_revision, result_revision, cells, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING`);
  const provenanceById = sql("SELECT * FROM office_ai_provenance WHERE workspace_id = ? AND id = ?");
  const listProvenance = sql("SELECT * FROM office_ai_provenance WHERE workspace_id = ? AND file_id = ? ORDER BY created_at DESC, id DESC LIMIT ?");
  const templateTypes = sql("SELECT * FROM office_template_types WHERE workspace_id = ? OR scope = 'deployment'");
  const createType = sql(`INSERT INTO office_template_types (id, workspace_id, kind, name, scope, department_id, position, archived, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateType = sql(`UPDATE office_template_types SET name = ?, position = ?, archived = ?, version = ?
    WHERE workspace_id = ? AND id = ? AND version = ?`);
  const orgTemplateById = sql("SELECT * FROM office_org_templates WHERE workspace_id = ? AND id = ?");
  const sharedById = sql(`SELECT * FROM office_org_templates WHERE (workspace_id = ? OR ${deploymentTemplates}) AND id = ?`);
  const createOrgTemplate = sql(`INSERT INTO office_org_templates (${orgTemplateColumns.join(", ")}) VALUES (${orgTemplateColumns.map(() => "?").join(", ")})`);
  const updateOrgTemplate = sql(`UPDATE office_org_templates SET title = ?, description = ?, category = ?, status = ?, version = ?, updated_at = ?, updated_by = ?,
    source_file_id = ?, snapshot_json = ?, preview = ?
    WHERE workspace_id = ? AND id = ? AND version = ?`);
  const deleteOrgTemplate = sql("DELETE FROM office_org_templates WHERE workspace_id = ? AND id = ? AND version = ?");
  const read = (workspace: string, file: string) => { const row = locale.get(workspace, file) as LocaleRow | undefined; return row && localeRow(row); };
  const readExport = (workspace: string, id: string) => { const row = exported.get(workspace, id) as ExportRow | undefined; return row && exportRow(row); };
  const readSpoken = (workspace: string, id: string) => { const row = spokenById.get(workspace, id) as SpokenDocumentRow | undefined; return row && spokenDocumentRow(row); };
  const readProvenance = (workspace: string, id: string) => { const row = provenanceById.get(workspace, id) as AiProvenanceRow | undefined; return row && aiProvenanceRow(row); };
  return repositoryOf<OfficeRepository>(database, {
    locale: read,
    fixLocale: (record) => { fixLocale.run(...localeValues(record)); return read(record.workspace, record.file)!; },
    updateLocale: (record: DocumentLocaleRecord, expected: number) => updateLocale.run(record.contentLanguage, record.calculationLocale, record.calculationTimeZone,
      record.version, record.updatedAt, record.updatedBy, record.workspace, record.file, expected).changes > 0,
    export: readExport,
    exportOf: (workspace, file) => { const row = exportOf.get(workspace, file) as ExportRow | undefined; return row && exportRow(row); },
    fixExport: (record) => { fixExport.run(...exportValues(record)); return readExport(record.workspace, record.id)!; },
    exported: (workspace, id, file) => void setFile.run(file, workspace, id),
    review: (workspace, file) => { const row = review.get(workspace, file) as ReviewRow | undefined; return row && reviewRow(row); },
    saveReview: (record, expected) => {
      const [workspace, file, ...change] = reviewValues(record);
      return (expected === 0 ? addReview.run(workspace, file, ...change) : updateReview.run(...change, workspace, file, expected)).changes > 0;
    },
    worktree: (workspace, id) => { const row = worktree.get(workspace, id) as WorktreeRow | undefined; return row && worktreeRow(row); },
    worktrees: (workspace, file) => (worktrees.all(workspace, file) as WorktreeRow[]).map(worktreeRow),
    listAllWorktrees: (workspace, states) => {
      if (states && states.length > 0) {
        return (sql(`SELECT * FROM office_worktrees WHERE workspace_id = ? AND state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at ASC, id ASC`)
          .all(workspace, ...states) as WorktreeRow[]).map(worktreeRow);
      }
      return (sql("SELECT * FROM office_worktrees WHERE workspace_id = ? ORDER BY created_at ASC, id ASC").all(workspace) as WorktreeRow[]).map(worktreeRow);
    },
    listWorktreeWorkspaces: (states) => {
      if (states && states.length > 0) {
        return (sql(`SELECT DISTINCT workspace_id FROM office_worktrees WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY workspace_id ASC`)
          .all(...states) as { workspace_id: string }[]).map((r) => r.workspace_id);
      }
      return (sql("SELECT DISTINCT workspace_id FROM office_worktrees ORDER BY workspace_id ASC").all() as { workspace_id: string }[]).map((r) => r.workspace_id);
    },
    openWorktree: (workspace, file, author, scope) => { const row = openWorktree.get(workspace, file, author, scope) as WorktreeRow | undefined; return row && worktreeRow(row); },
    addWorktree: (record) => void addWorktree.run(...worktreeValues(record)),
    // The states come from the caller's own list, never from a request.
    moveWorktree: (record, from) => sql(`UPDATE office_worktrees SET state = ?, record = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND state IN (${from.map(() => "?").join(", ")})`)
      .run(...worktreeChange(record), record.workspace, record.id, ...from).changes > 0,
    saveSpokenDocument: (record) => { saveSpoken.run(...spokenDocumentValues(record)); return readSpoken(record.workspace, record.id)!; },
    latestSpokenDocument: (workspace, source) => { const row = latestSpoken.get(workspace, source) as SpokenDocumentRow | undefined; return row && spokenDocumentRow(row); },
    spokenDocument: readSpoken,
    saveAiProvenance: (record) => { saveProvenance.run(...aiProvenanceValues(record)); return readProvenance(record.workspace, record.id)!; },
    listAiProvenance: (workspace, file, limit = 50) => (listProvenance.all(workspace, file, limit) as AiProvenanceRow[]).map(aiProvenanceRow),
    hiddenStarters: (workspace) => (sql("SELECT * FROM office_hidden_starters WHERE workspace_id = ? OR scope = 'deployment'")
      .all(workspace) as HiddenStarterRow[]).map(hiddenStarter),
    setStarterHidden: (workspace, starter, hidden) => {
      const { kind, id, scope, departmentId = "" } = starter;
      const statement = hidden
        ? "INSERT INTO office_hidden_starters (workspace_id, kind, id, scope, department_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
        : "DELETE FROM office_hidden_starters WHERE (workspace_id = ? OR scope = 'deployment') AND kind = ? AND id = ? AND scope = ? AND department_id = ?";
      return sql(statement).run(workspace, kind, id, scope, departmentId).changes > 0;
    },
    templateTypes: (workspace) => (templateTypes.all(workspace) as LibraryTypeRow[]).map(templateTypeFromRow),
    createTemplateType: (record) => void createType.run(...templateTypeValues(record)),
    updateTemplateType: (record, expected) => updateType.run(
      record.name, record.position, Number(record.archived), record.version, record.workspace, record.id, expected,
    ).changes > 0,
    orgTemplates: (workspace, filter = {}) => {
      const clauses = [filter.includeDeployment ? `(workspace_id = ? OR ${deploymentTemplates})` : "workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.id) { clauses.push("id = ?"); params.push(filter.id); }
      if (filter.kind) { clauses.push("kind = ?"); params.push(filter.kind); }
      if (!filter.includeArchived) clauses.push("status = 'published'");
      return (sql(`SELECT ${orgTemplateEntryColumns.join(", ")} FROM office_org_templates WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id ASC`).all(...params) as OrgTemplateRow[]).map(orgTemplateEntryFromRow);
    },
    orgTemplate: (workspace, id, includeDeployment) => {
      const row = (includeDeployment ? sharedById : orgTemplateById).get(workspace, id) as OrgTemplateRow | undefined;
      return row && orgTemplateFromRow(row);
    },
    createOrgTemplate: (record) => void createOrgTemplate.run(...orgTemplateValues(record)),
    updateOrgTemplate: (record, expected) => updateOrgTemplate.run(
      record.title, record.description, record.category, record.status, record.version, record.updatedAt, record.updatedBy,
      record.sourceFileId ?? null, JSON.stringify(record.snapshot), record.preview, record.workspace, record.id, expected,
    ).changes > 0,
    deleteOrgTemplate: (workspace, id, expected) => deleteOrgTemplate.run(workspace, id, expected).changes > 0,
  });
}
