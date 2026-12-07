import type { AiDisclosureRepository } from "@open-workspace/models-server/disclosure-repository";
import {
  aiDisclosurePolicyFromRow,
  aiDisclosurePolicyValues,
  aiDisclosureRecordFromRow,
  aiDisclosureRecordValues,
  aiDisclosureUserPrefsFromRow,
  aiDisclosureUserPrefsValues,
  aiTextMarkFromRow,
  aiTextMarkValues,
  type AiDisclosurePolicyRow,
  type AiDisclosureRecordRow,
  type AiDisclosureUserPrefsRow,
  type AiTextMarkRow,
} from "../schema/ai-disclosure.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteAiDisclosure(database: SqliteDatabase): AiDisclosureRepository {
  const sql = (text: string) => database.prepare(text);

  const getPolicy = sql("SELECT * FROM models_ai_disclosure_policies WHERE workspace_id = ?");
  const putPolicy = sql(`INSERT INTO models_ai_disclosure_policies (
      workspace_id, explicit_enabled, implicit_enabled, interaction_enabled, styles_json, service_provider_code, updated_at, updated_by
    ) VALUES (${marks(8)})
    ON CONFLICT (workspace_id) DO UPDATE SET
      explicit_enabled = excluded.explicit_enabled,
      implicit_enabled = excluded.implicit_enabled,
      interaction_enabled = excluded.interaction_enabled,
      styles_json = excluded.styles_json,
      service_provider_code = excluded.service_provider_code,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by`);

  const getPrefs = sql("SELECT * FROM models_ai_disclosure_user_prefs WHERE workspace_id = ? AND user_id = ?");
  const putPrefs = sql(`INSERT INTO models_ai_disclosure_user_prefs (
      workspace_id, user_id, hide_badges_own_view, updated_at
    ) VALUES (${marks(4)})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET
      hide_badges_own_view = excluded.hide_badges_own_view,
      updated_at = excluded.updated_at`);

  const putRecord = sql(`INSERT INTO models_ai_disclosure_records (
      workspace_id, id, resource_type, resource_id, content_kind, model_use, standards_json,
      human_edited, source_origin, explicit_label, service_provider_code, details_json, created_at, updated_at
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      standards_json = excluded.standards_json,
      human_edited = excluded.human_edited,
      explicit_label = excluded.explicit_label,
      service_provider_code = excluded.service_provider_code,
      details_json = excluded.details_json,
      updated_at = excluded.updated_at`);
  const getRecord = sql("SELECT * FROM models_ai_disclosure_records WHERE workspace_id = ? AND id = ?");
  const markHumanEdited = sql("UPDATE models_ai_disclosure_records SET human_edited = 1, updated_at = ? WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? AND human_edited = 0");

  const putTextMark = sql(`INSERT INTO models_ai_text_marks (
      workspace_id, id, file_id, block_key, excerpt, model_use, generated_at, human_edited, human_edited_at, revision, created_at, updated_at
    ) VALUES (${marks(12)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      excerpt = excluded.excerpt,
      human_edited = excluded.human_edited,
      human_edited_at = excluded.human_edited_at,
      revision = excluded.revision,
      updated_at = excluded.updated_at`);
  const listTextMarks = sql("SELECT * FROM models_ai_text_marks WHERE workspace_id = ? AND file_id = ? ORDER BY created_at DESC, id ASC");
  const markAllTextEdited = sql("UPDATE models_ai_text_marks SET human_edited = 1, human_edited_at = ?, updated_at = ? WHERE workspace_id = ? AND file_id = ? AND human_edited = 0");
  const markBlockTextEdited = sql("UPDATE models_ai_text_marks SET human_edited = 1, human_edited_at = ?, updated_at = ? WHERE workspace_id = ? AND file_id = ? AND block_key = ? AND human_edited = 0");

  return repositoryOf<AiDisclosureRepository>(database, {
    getPolicy(workspace) {
      const row = getPolicy.get(workspace) as AiDisclosurePolicyRow | undefined;
      return row ? aiDisclosurePolicyFromRow(row) : undefined;
    },
    putPolicy(policy) {
      putPolicy.run(...aiDisclosurePolicyValues(policy));
    },

    getUserPreferences(workspace, userId) {
      const row = getPrefs.get(workspace, userId) as AiDisclosureUserPrefsRow | undefined;
      return row ? aiDisclosureUserPrefsFromRow(row) : undefined;
    },
    putUserPreferences(prefs) {
      putPrefs.run(...aiDisclosureUserPrefsValues(prefs));
    },

    putRecord(record) {
      putRecord.run(...aiDisclosureRecordValues(record));
    },
    getRecord(workspace, id) {
      const row = getRecord.get(workspace, id) as AiDisclosureRecordRow | undefined;
      return row ? aiDisclosureRecordFromRow(row) : undefined;
    },
    listRecords(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.modelUse) { where.push("model_use = ?"); values.push(filter.modelUse); }
      if (filter.contentKind) { where.push("content_kind = ?"); values.push(filter.contentKind); }
      if (filter.sourceOrigin) { where.push("source_origin = ?"); values.push(filter.sourceOrigin); }
      if (filter.resourceType) { where.push("resource_type = ?"); values.push(filter.resourceType); }
      if (filter.resourceId) { where.push("resource_id = ?"); values.push(filter.resourceId); }
      if (filter.from !== undefined) { where.push("created_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("created_at <= ?"); values.push(filter.to); }
      values.push(Math.max(1, Math.min(500, filter.limit ?? 100)));
      const rows = database.prepare(
        `SELECT * FROM models_ai_disclosure_records WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`,
      ).all(...values) as AiDisclosureRecordRow[];
      return rows.map(aiDisclosureRecordFromRow);
    },
    listRecordsForResources(workspace, resourceType, resourceIds) {
      if (!resourceIds.length) return [];
      const unique = [...new Set(resourceIds)];
      const rows = database.prepare(
        `SELECT * FROM models_ai_disclosure_records WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(unique.length)}) ORDER BY updated_at DESC, created_at DESC, id ASC`,
      ).all(workspace, resourceType, ...unique) as AiDisclosureRecordRow[];
      return rows.map(aiDisclosureRecordFromRow);
    },
    markRecordsHumanEdited(workspace, resourceType, resourceId, updatedAt) {
      return Number(markHumanEdited.run(updatedAt, workspace, resourceType, resourceId).changes ?? 0);
    },

    putTextMark(workspace, mark, timestamps) {
      putTextMark.run(...aiTextMarkValues(workspace, mark, timestamps));
    },
    listTextMarks(workspace, fileId) {
      return (listTextMarks.all(workspace, fileId) as AiTextMarkRow[]).map(aiTextMarkFromRow);
    },
    markTextMarksHumanEdited(workspace, fileId, blockKey, editedAtIso, updatedAt) {
      if (blockKey !== undefined) {
        markBlockTextEdited.run(editedAtIso, updatedAt, workspace, fileId, blockKey);
      } else {
        markAllTextEdited.run(editedAtIso, updatedAt, workspace, fileId);
      }
      return (listTextMarks.all(workspace, fileId) as AiTextMarkRow[]).map(aiTextMarkFromRow);
    },
  });
}
