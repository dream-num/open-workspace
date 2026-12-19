import type { OfficeRepository } from "@open-workspace/office-server/repository";
import { deploymentTemplates, hiddenStarter, type HiddenStarterRow, templateTypeFromRow, templateTypeValues, type LibraryTypeRow } from "../schema/document-management.ts";
import { orgTemplateColumns, orgTemplateEntryColumns, orgTemplateEntryFromRow, orgTemplateFromRow, orgTemplateValues, type OrgTemplateRow } from "../schema/document-management.ts";
import {
  aiProvenanceRow, aiProvenanceValues, exportRow, exportValues, localeRow, localeValues, reviewRow, reviewValues, spokenDocumentRow, spokenDocumentValues, worktreeChange, worktreeRow, worktreeValues,
  type AiProvenanceRow, type ExportRow, type LocaleRow, type ReviewRow, type SpokenDocumentRow, type WorktreeRow,
} from "../schema/office.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresOffice(database: PostgresDatabase): OfficeRepository {
  const read = async (on: Queryable, workspace: string, file: string) => {
    const row = (await on.query<LocaleRow>("SELECT * FROM office_document_locales WHERE workspace_id = $1 AND file_id = $2", [workspace, file])).rows[0];
    return row && localeRow(row);
  };
  const readExport = async (on: Queryable, workspace: string, id: string) => {
    const row = (await on.query<ExportRow>("SELECT * FROM office_exports WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
    return row && exportRow(row);
  };
  const readSpoken = async (on: Queryable, workspace: string, id: string) => {
    const row = (await on.query<SpokenDocumentRow>("SELECT * FROM office_spoken_documents WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
    return row && spokenDocumentRow(row);
  };
  const readProvenance = async (on: Queryable, workspace: string, id: string) => {
    const row = (await on.query<AiProvenanceRow>("SELECT * FROM office_ai_provenance WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
    return row && aiProvenanceRow(row);
  };
  return repositoryOf<OfficeRepository>(database, {
    locale: read,
    async fixLocale(on, record) {
      await on.query(`INSERT INTO office_document_locales (workspace_id, file_id, content_language, calculation_locale, calculation_time_zone, origin, version,
        imported, created_at, created_by, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, file_id) DO NOTHING`, localeValues(record));
      return (await read(on, record.workspace, record.file))!;
    },
    async updateLocale(on, record, expected) {
      const result = await on.query(`UPDATE office_document_locales SET content_language = $1, calculation_locale = $2, calculation_time_zone = $3, version = $4,
        updated_at = $5, updated_by = $6 WHERE workspace_id = $7 AND file_id = $8 AND version = $9`,
      [record.contentLanguage, record.calculationLocale, record.calculationTimeZone, record.version, record.updatedAt, record.updatedBy, record.workspace, record.file, expected]);
      return (result.rowCount ?? 0) > 0;
    },
    export: readExport,
    async exportOf(on, workspace, file) {
      const row = (await on.query<ExportRow>("SELECT * FROM office_exports WHERE workspace_id = $1 AND file_id = $2", [workspace, file])).rows[0];
      return row && exportRow(row);
    },
    async fixExport(on, record) {
      await on.query("INSERT INTO office_exports (workspace_id, id, source_id, file_id, record, asked_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, id) DO NOTHING", exportValues(record));
      return (await readExport(on, record.workspace, record.id))!;
    },
    async exported(on, workspace, id, file) {
      await on.query("UPDATE office_exports SET file_id = $1 WHERE workspace_id = $2 AND id = $3", [file, workspace, id]);
    },
    async review(on, workspace, file) {
      const row = (await on.query<ReviewRow>("SELECT * FROM office_document_reviews WHERE workspace_id = $1 AND file_id = $2", [workspace, file])).rows[0];
      return row && reviewRow(row);
    },
    async saveReview(on, record, expected) {
      const values = reviewValues(record);
      const result = expected === 0
        ? await on.query(`INSERT INTO office_document_reviews (workspace_id, file_id, enabled, reviewers, version, disabled_at, updated_at, updated_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (workspace_id, file_id) DO NOTHING`, values)
        : await on.query(`UPDATE office_document_reviews SET enabled = $3, reviewers = $4, version = $5, disabled_at = $6, updated_at = $7, updated_by = $8
          WHERE workspace_id = $1 AND file_id = $2 AND version = $9`, [...values, expected]);
      return (result.rowCount ?? 0) > 0;
    },
    async worktree(on, workspace, id) {
      const row = (await on.query<WorktreeRow>("SELECT * FROM office_worktrees WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && worktreeRow(row);
    },
    async worktrees(on, workspace, file) {
      return (await on.query<WorktreeRow>("SELECT * FROM office_worktrees WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at DESC, id COLLATE \"C\" DESC", [workspace, file])).rows.map(worktreeRow);
    },
    async listAllWorktrees(on, workspace, states) {
      if (states && states.length > 0) {
        return (await on.query<WorktreeRow>(
          "SELECT * FROM office_worktrees WHERE workspace_id = $1 AND state = ANY($2) ORDER BY created_at ASC, id COLLATE \"C\" ASC",
          [workspace, [...states]],
        )).rows.map(worktreeRow);
      }
      return (await on.query<WorktreeRow>(
        "SELECT * FROM office_worktrees WHERE workspace_id = $1 ORDER BY created_at ASC, id COLLATE \"C\" ASC",
        [workspace],
      )).rows.map(worktreeRow);
    },
    async listWorktreeWorkspaces(on, states) {
      if (states && states.length > 0) {
        return (await on.query<{ workspace_id: string }>(
          "SELECT DISTINCT workspace_id FROM office_worktrees WHERE state = ANY($1) ORDER BY workspace_id COLLATE \"C\" ASC",
          [[...states]],
        )).rows.map((r) => r.workspace_id);
      }
      return (await on.query<{ workspace_id: string }>(
        "SELECT DISTINCT workspace_id FROM office_worktrees ORDER BY workspace_id COLLATE \"C\" ASC",
      )).rows.map((r) => r.workspace_id);
    },
    async openWorktree(on, workspace, file, author, scope) {
      const row = (await on.query<WorktreeRow>(`SELECT * FROM office_worktrees WHERE workspace_id = $1 AND file_id = $2 AND author = $3 AND scope = $4 AND state = 'written'
        ORDER BY created_at DESC LIMIT 1`, [workspace, file, author, scope])).rows[0];
      return row && worktreeRow(row);
    },
    async addWorktree(on, record) {
      await on.query(`INSERT INTO office_worktrees (workspace_id, id, file_id, state, author, scope, base_revision, record, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, worktreeValues(record));
    },
    async moveWorktree(on, record, from) {
      const result = await on.query("UPDATE office_worktrees SET state = $1, record = $2, updated_at = $3 WHERE workspace_id = $4 AND id = $5 AND state = ANY($6)",
        [...worktreeChange(record), record.workspace, record.id, from]);
      return (result.rowCount ?? 0) > 0;
    },
    async saveSpokenDocument(on, record) {
      await on.query(`INSERT INTO office_spoken_documents (workspace_id, id, source_id, file_id, source_revision, media_type, sections, task_id, created_at, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (workspace_id, id) DO NOTHING`, spokenDocumentValues(record));
      return (await readSpoken(on, record.workspace, record.id))!;
    },
    async latestSpokenDocument(on, workspace, source) {
      const row = (await on.query<SpokenDocumentRow>("SELECT * FROM office_spoken_documents WHERE workspace_id = $1 AND source_id = $2 ORDER BY created_at DESC, id COLLATE \"C\" DESC LIMIT 1", [workspace, source])).rows[0];
      return row && spokenDocumentRow(row);
    },
    spokenDocument: readSpoken,
    async saveAiProvenance(on, record) {
      await on.query(`INSERT INTO office_ai_provenance (workspace_id, id, file_id, sheet_name, target_range, capability, source_revision, result_revision, cells, created_at, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (workspace_id, id) DO NOTHING`, aiProvenanceValues(record));
      return (await readProvenance(on, record.workspace, record.id))!;
    },
    async listAiProvenance(on, workspace, file, limit = 50) {
      return (await on.query<AiProvenanceRow>(
        "SELECT * FROM office_ai_provenance WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at DESC, id COLLATE \"C\" DESC LIMIT $3",
        [workspace, file, limit],
      )).rows.map(aiProvenanceRow);
    },
    async hiddenStarters(on, workspace) {
      const result = await on.query<HiddenStarterRow>("SELECT * FROM office_hidden_starters WHERE workspace_id = $1 OR scope = 'deployment'", [workspace]);
      return result.rows.map(hiddenStarter);
    },
    async setStarterHidden(on, workspace, starter, hidden) {
      const { kind, id, scope, departmentId = "" } = starter;
      const statement = hidden
        ? "INSERT INTO office_hidden_starters (workspace_id, kind, id, scope, department_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING"
        : "DELETE FROM office_hidden_starters WHERE (workspace_id = $1 OR scope = 'deployment') AND kind = $2 AND id = $3 AND scope = $4 AND department_id = $5";
      const result = await on.query(statement, [workspace, kind, id, scope, departmentId]);
      return (result.rowCount ?? 0) > 0;
    },
    async templateTypes(on, workspace) {
      const result = await on.query<LibraryTypeRow>("SELECT * FROM office_template_types WHERE workspace_id = $1 OR scope = 'deployment'", [workspace]);
      return result.rows.map(templateTypeFromRow);
    },
    async createTemplateType(on, record) {
      await on.query(`INSERT INTO office_template_types (id, workspace_id, kind, name, scope, department_id, position, archived, version)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, templateTypeValues(record));
    },
    async updateTemplateType(on, record, expected) {
      const result = await on.query(`UPDATE office_template_types SET name = $1, position = $2, archived = $3, version = $4
        WHERE workspace_id = $5 AND id = $6 AND version = $7`,
        [record.name, record.position, Number(record.archived), record.version, record.workspace, record.id, expected]);
      return (result.rowCount ?? 0) > 0;
    },
    async orgTemplates(on, workspace, filter = {}) {
      const clauses = [filter.includeDeployment ? `(workspace_id = $1 OR ${deploymentTemplates})` : "workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.id) { params.push(filter.id); clauses.push(`id = $${params.length}`); }
      if (filter.kind) { params.push(filter.kind); clauses.push(`kind = $${params.length}`); }
      if (!filter.includeArchived) clauses.push("status = 'published'");
      return (await on.query<OrgTemplateRow>(`SELECT ${orgTemplateEntryColumns.join(", ")} FROM office_org_templates WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC`, params)).rows.map(orgTemplateEntryFromRow);
    },
    async orgTemplate(on, workspace, id, includeDeployment) {
      const scope = includeDeployment ? `(workspace_id = $1 OR ${deploymentTemplates})` : "workspace_id = $1";
      const row = (await on.query<OrgTemplateRow>(`SELECT * FROM office_org_templates WHERE ${scope} AND id = $2`, [workspace, id])).rows[0];
      return row && orgTemplateFromRow(row);
    },
    async createOrgTemplate(on, record) {
      await on.query(
        `INSERT INTO office_org_templates (${orgTemplateColumns.join(", ")}) VALUES (${orgTemplateColumns.map((_, i) => `$${i + 1}`).join(", ")})`,
        orgTemplateValues(record),
      );
    },
    async updateOrgTemplate(on, record, expected) {
      const result = await on.query(
        `UPDATE office_org_templates SET title = $1, description = $2, category = $3, status = $4, version = $5, updated_at = $6, updated_by = $7,
         source_file_id = $8, snapshot_json = $9, preview = $10 WHERE workspace_id = $11 AND id = $12 AND version = $13`,
        [record.title, record.description, record.category, record.status, record.version, record.updatedAt, record.updatedBy,
          record.sourceFileId ?? null, JSON.stringify(record.snapshot), record.preview, record.workspace, record.id, expected],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async deleteOrgTemplate(on, workspace, id, expected) {
      return ((await on.query("DELETE FROM office_org_templates WHERE workspace_id = $1 AND id = $2 AND version = $3", [workspace, id, expected])).rowCount ?? 0) > 0;
    },
  }, { lock: "office" });
}
