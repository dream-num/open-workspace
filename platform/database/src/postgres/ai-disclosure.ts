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
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function postgresAiDisclosure(database: PostgresDatabase): AiDisclosureRepository {
  return repositoryOf<AiDisclosureRepository>(database, {
    getPolicy: async (on, workspace) => {
      const row = (await on.query<AiDisclosurePolicyRow>("SELECT * FROM models_ai_disclosure_policies WHERE workspace_id = $1", [workspace])).rows[0];
      return row ? aiDisclosurePolicyFromRow(row) : undefined;
    },
    putPolicy: async (on, policy) => {
      await on.query(
        `INSERT INTO models_ai_disclosure_policies (
          workspace_id, explicit_enabled, implicit_enabled, interaction_enabled, styles_json, service_provider_code, updated_at, updated_by
        ) VALUES (${ph(8)})
        ON CONFLICT (workspace_id) DO UPDATE SET
          explicit_enabled = excluded.explicit_enabled,
          implicit_enabled = excluded.implicit_enabled,
          interaction_enabled = excluded.interaction_enabled,
          styles_json = excluded.styles_json,
          service_provider_code = excluded.service_provider_code,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`,
        aiDisclosurePolicyValues(policy),
      );
    },

    getUserPreferences: async (on, workspace, userId) => {
      const row = (await on.query<AiDisclosureUserPrefsRow>(
        "SELECT * FROM models_ai_disclosure_user_prefs WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      )).rows[0];
      return row ? aiDisclosureUserPrefsFromRow(row) : undefined;
    },
    putUserPreferences: async (on, prefs) => {
      await on.query(
        `INSERT INTO models_ai_disclosure_user_prefs (
          workspace_id, user_id, hide_badges_own_view, updated_at
        ) VALUES (${ph(4)})
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          hide_badges_own_view = excluded.hide_badges_own_view,
          updated_at = excluded.updated_at`,
        aiDisclosureUserPrefsValues(prefs),
      );
    },

    putRecord: async (on, record) => {
      await on.query(
        `INSERT INTO models_ai_disclosure_records (
          workspace_id, id, resource_type, resource_id, content_kind, model_use, standards_json,
          human_edited, source_origin, explicit_label, service_provider_code, details_json, created_at, updated_at
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          standards_json = excluded.standards_json,
          human_edited = excluded.human_edited,
          explicit_label = excluded.explicit_label,
          service_provider_code = excluded.service_provider_code,
          details_json = excluded.details_json,
          updated_at = excluded.updated_at`,
        aiDisclosureRecordValues(record),
      );
    },
    getRecord: async (on, workspace, id) => {
      const row = (await on.query<AiDisclosureRecordRow>(
        "SELECT * FROM models_ai_disclosure_records WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? aiDisclosureRecordFromRow(row) : undefined;
    },
    listRecords: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown, op = "=") => { values.push(val); where.push(`${col} ${op} $${values.length}`); };
      if (filter.modelUse) push("model_use", filter.modelUse);
      if (filter.contentKind) push("content_kind", filter.contentKind);
      if (filter.sourceOrigin) push("source_origin", filter.sourceOrigin);
      if (filter.resourceType) push("resource_type", filter.resourceType);
      if (filter.resourceId) push("resource_id", filter.resourceId);
      if (filter.from !== undefined) push("created_at", filter.from, ">=");
      if (filter.to !== undefined) push("created_at", filter.to, "<=");
      values.push(Math.max(1, Math.min(500, filter.limit ?? 100)));
      const res = await on.query<AiDisclosureRecordRow>(
        `SELECT * FROM models_ai_disclosure_records WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`,
        values,
      );
      return res.rows.map(aiDisclosureRecordFromRow);
    },
    listRecordsForResources: async (on, workspace, resourceType, resourceIds) => {
      if (!resourceIds.length) return [];
      const unique = [...new Set(resourceIds)];
      const res = await on.query<AiDisclosureRecordRow>(
        `SELECT * FROM models_ai_disclosure_records WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3::text[]) ORDER BY updated_at DESC, created_at DESC, id COLLATE "C" ASC`,
        [workspace, resourceType, unique],
      );
      return res.rows.map(aiDisclosureRecordFromRow);
    },
    markRecordsHumanEdited: async (on, workspace, resourceType, resourceId, updatedAt) => {
      const res = await on.query(
        "UPDATE models_ai_disclosure_records SET human_edited = 1, updated_at = $1 WHERE workspace_id = $2 AND resource_type = $3 AND resource_id = $4 AND human_edited = 0",
        [updatedAt, workspace, resourceType, resourceId],
      );
      return res.rowCount ?? 0;
    },

    putTextMark: async (on, workspace, mark, timestamps) => {
      await on.query(
        `INSERT INTO models_ai_text_marks (
          workspace_id, id, file_id, block_key, excerpt, model_use, generated_at, human_edited, human_edited_at, revision, created_at, updated_at
        ) VALUES (${ph(12)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          excerpt = excluded.excerpt,
          human_edited = excluded.human_edited,
          human_edited_at = excluded.human_edited_at,
          revision = excluded.revision,
          updated_at = excluded.updated_at`,
        aiTextMarkValues(workspace, mark, timestamps),
      );
    },
    listTextMarks: async (on, workspace, fileId) => {
      const res = await on.query<AiTextMarkRow>(
        'SELECT * FROM models_ai_text_marks WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at DESC, id COLLATE "C" ASC',
        [workspace, fileId],
      );
      return res.rows.map(aiTextMarkFromRow);
    },
    markTextMarksHumanEdited: async (on, workspace, fileId, blockKey, editedAtIso, updatedAt) => {
      if (blockKey !== undefined) {
        await on.query(
          "UPDATE models_ai_text_marks SET human_edited = 1, human_edited_at = $1, updated_at = $2 WHERE workspace_id = $3 AND file_id = $4 AND block_key = $5 AND human_edited = 0",
          [editedAtIso, updatedAt, workspace, fileId, blockKey],
        );
      } else {
        await on.query(
          "UPDATE models_ai_text_marks SET human_edited = 1, human_edited_at = $1, updated_at = $2 WHERE workspace_id = $3 AND file_id = $4 AND human_edited = 0",
          [editedAtIso, updatedAt, workspace, fileId],
        );
      }
      const res = await on.query<AiTextMarkRow>(
        'SELECT * FROM models_ai_text_marks WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at DESC, id COLLATE "C" ASC',
        [workspace, fileId],
      );
      return res.rows.map(aiTextMarkFromRow);
    },
  });
}
