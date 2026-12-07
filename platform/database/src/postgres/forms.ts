import type { FormsRepository } from "@open-workspace/forms-server/repository";
import {
  challengeRowToStored,
  dedupKeyRowToStored,
  formRowToStored,
  formStoredToValues,
  responseRowToStored,
  responseStoredToValues,
  sheetSyncRowToStored,
  uploadRowToStored,
  type FormChallengeRow,
  type FormDedupKeyRow,
  type FormDefinitionRow,
  type FormResponseRow,
  type FormSheetSyncRow,
  type FormUploadRow,
} from "../schema/forms.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresForms(database: PostgresDatabase): FormsRepository {
  return repositoryOf<FormsRepository>(database, {
    async getForm(on, workspaceId, formId) {
      const row = (await on.query<FormDefinitionRow>("SELECT * FROM forms_definitions WHERE workspace_id = $1 AND id = $2", [workspaceId, formId])).rows[0];
      return row ? formRowToStored(row) : undefined;
    },
    async getFormByFileId(on, workspaceId, fileId) {
      const row = (await on.query<FormDefinitionRow>("SELECT * FROM forms_definitions WHERE workspace_id = $1 AND file_id = $2", [workspaceId, fileId])).rows[0];
      return row ? formRowToStored(row) : undefined;
    },
    async getFormByPublicToken(on, publicToken) {
      const row = (await on.query<FormDefinitionRow>("SELECT * FROM forms_definitions WHERE public_token = $1", [publicToken])).rows[0];
      return row ? formRowToStored(row) : undefined;
    },
    async listForms(on, workspaceId) {
      return (await on.query<FormDefinitionRow>('SELECT * FROM forms_definitions WHERE workspace_id = $1 ORDER BY updated_at DESC, id COLLATE "C" ASC', [workspaceId])).rows.map(formRowToStored);
    },
    async listWorkspacesWithForms(on) {
      return (await on.query<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM forms_definitions ORDER BY workspace_id COLLATE "C" ASC')).rows.map((r) => r.workspace_id);
    },
    async listFormsByBaseFile(on, workspaceId, baseFileId) {
      return (await on.query<FormDefinitionRow>('SELECT * FROM forms_definitions WHERE workspace_id = $1 AND base_file_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC', [workspaceId, baseFileId])).rows.map(formRowToStored);
    },
    async createForm(on, form) {
      await on.query(`
        INSERT INTO forms_definitions (
          workspace_id, id, file_id, base_file_id, table_id, table_name, linked_sheet_file_id, upload_folder_id,
          public_token, status, title, description, theme_json, sections_json, questions_json, quiz_config_json,
          publishing_json, post_submit_json, template_id, version, created_by, created_at, updated_at, published_at, closed_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
      `, [...formStoredToValues(form)]);
    },
    async updateForm(on, form, expectedVersion) {
      const res = await on.query(`
        UPDATE forms_definitions SET
          table_id = $1, table_name = $2, linked_sheet_file_id = $3, upload_folder_id = $4, public_token = $5,
          status = $6, title = $7, description = $8, theme_json = $9, sections_json = $10, questions_json = $11,
          quiz_config_json = $12, publishing_json = $13, post_submit_json = $14, version = $15, updated_at = $16,
          published_at = $17, closed_at = $18
        WHERE workspace_id = $19 AND id = $20 AND version = $21
      `, [
        form.tableId,
        form.tableName,
        form.linkedSheetFileId ?? null,
        form.uploadFolderId ?? null,
        form.publicToken ?? null,
        form.status,
        form.title,
        form.description,
        JSON.stringify(form.theme),
        JSON.stringify(form.sections),
        JSON.stringify(form.questions),
        JSON.stringify(form.quizConfig),
        JSON.stringify(form.publishing),
        JSON.stringify(form.postSubmit),
        form.version,
        form.updatedAt,
        form.publishedAt ?? null,
        form.closedAt ?? null,
        form.workspaceId,
        form.id,
        expectedVersion,
      ]);
      return (res.rowCount ?? 0) > 0;
    },
    async deleteForm(on, workspaceId, formId) {
      const res = await on.query("DELETE FROM forms_definitions WHERE workspace_id = $1 AND id = $2", [workspaceId, formId]);
      return (res.rowCount ?? 0) > 0;
    },

    async getDedupKey(on, workspaceId, formId) {
      const row = (await on.query<FormDedupKeyRow>("SELECT * FROM forms_dedup_keys WHERE workspace_id = $1 AND form_id = $2", [workspaceId, formId])).rows[0];
      return row ? dedupKeyRowToStored(row) : undefined;
    },
    async putDedupKey(on, rec) {
      await on.query(
        "INSERT INTO forms_dedup_keys (workspace_id, form_id, sealed_key, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, form_id) DO NOTHING",
        [rec.workspaceId, rec.formId, rec.sealedKey, rec.createdAt],
      );
    },

    async getResponse(on, workspaceId, responseId) {
      const row = (await on.query<FormResponseRow>("SELECT * FROM forms_responses WHERE workspace_id = $1 AND id = $2", [workspaceId, responseId])).rows[0];
      return row ? responseRowToStored(row) : undefined;
    },
    async listResponses(on, workspaceId, formId, opts) {
      const limit = opts?.limit ?? 10000;
      const offset = opts?.offset ?? 0;
      return (await on.query<FormResponseRow>(
        'SELECT * FROM forms_responses WHERE workspace_id = $1 AND form_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC LIMIT $3 OFFSET $4',
        [workspaceId, formId, limit, offset],
      )).rows.map(responseRowToStored);
    },
    async countResponses(on, workspaceId, formId) {
      const row = (await on.query<{ cnt: string }>("SELECT COUNT(*) AS cnt FROM forms_responses WHERE workspace_id = $1 AND form_id = $2", [workspaceId, formId])).rows[0];
      return Number(row?.cnt ?? 0);
    },
    async listResponsesByRespondent(on, workspaceId, formId, userId) {
      return (await on.query<FormResponseRow>(
        'SELECT * FROM forms_responses WHERE workspace_id = $1 AND form_id = $2 AND respondent_user_id = $3 ORDER BY created_at DESC, id COLLATE "C" ASC',
        [workspaceId, formId, userId],
      )).rows.map(responseRowToStored);
    },
    async hasResponseByDedupHash(on, workspaceId, formId, dedupHash) {
      const rows = (await on.query("SELECT 1 FROM forms_responses WHERE workspace_id = $1 AND form_id = $2 AND dedup_hash = $3 LIMIT 1", [workspaceId, formId, dedupHash])).rows;
      return rows.length > 0;
    },
    async createResponse(on, response) {
      const res = await on.query(`
        INSERT INTO forms_responses (
          workspace_id, id, form_id, base_record_id, respondent_user_id, dedup_hash, respondent_input_email,
          score_earned, score_possible, grade_status, grade_released_at, manual_grades_json, answers_json,
          record_locked, version, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (workspace_id, form_id, dedup_hash) DO NOTHING
      `, [...responseStoredToValues(response)]);
      return (res.rowCount ?? 0) > 0;
    },
    async updateResponse(on, r, expectedVersion) {
      const res = await on.query(`
        UPDATE forms_responses SET
          respondent_input_email = $1, score_earned = $2, score_possible = $3, grade_status = $4, grade_released_at = $5,
          manual_grades_json = $6, answers_json = $7, record_locked = $8, version = $9, updated_at = $10
        WHERE workspace_id = $11 AND id = $12 AND version = $13
      `, [
        r.respondentInputEmail,
        r.scoreEarned,
        r.scorePossible,
        r.gradeStatus,
        r.gradeReleasedAt,
        JSON.stringify(r.manualGrades),
        JSON.stringify(r.answers),
        r.recordLocked ? 1 : 0,
        r.version,
        r.updatedAt,
        r.workspaceId,
        r.id,
        expectedVersion,
      ]);
      return (res.rowCount ?? 0) > 0;
    },
    async deleteResponse(on, workspaceId, responseId) {
      const res = await on.query("DELETE FROM forms_responses WHERE workspace_id = $1 AND id = $2", [workspaceId, responseId]);
      return (res.rowCount ?? 0) > 0;
    },
    async markResponsesLocked(on, workspaceId, formId, responseIds, locked, updatedAt) {
      if (!responseIds.length) return 0;
      const res = await on.query(
        "UPDATE forms_responses SET record_locked = $1, updated_at = $2 WHERE workspace_id = $3 AND form_id = $4 AND id = ANY($5::text[])",
        [locked ? 1 : 0, updatedAt, workspaceId, formId, responseIds],
      );
      return res.rowCount ?? 0;
    },
    async listLockedBaseRecordIds(on, workspaceId, baseFileId, tableId) {
      const rows = tableId
        ? (await on.query<{ base_record_id: string }>(`
            SELECT r.base_record_id
            FROM forms_responses r
            INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
            WHERE r.workspace_id = $1 AND f.base_file_id = $2 AND f.table_id = $3 AND r.record_locked = 1
            GROUP BY r.base_record_id
            ORDER BY r.base_record_id COLLATE "C" ASC
          `, [workspaceId, baseFileId, tableId])).rows
        : (await on.query<{ base_record_id: string }>(`
            SELECT r.base_record_id
            FROM forms_responses r
            INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
            WHERE r.workspace_id = $1 AND f.base_file_id = $2 AND r.record_locked = 1
            GROUP BY r.base_record_id
            ORDER BY r.base_record_id COLLATE "C" ASC
          `, [workspaceId, baseFileId])).rows;
      return rows.map((row) => row.base_record_id);
    },
    async listLockedBaseRecordsByTable(on, workspaceId, baseFileId) {
      const rows = (await on.query<{ table_id: string; base_record_id: string }>(`
        SELECT f.table_id, r.base_record_id
        FROM forms_responses r
        INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
        WHERE r.workspace_id = $1 AND f.base_file_id = $2 AND r.record_locked = 1
        GROUP BY f.table_id, r.base_record_id
        ORDER BY f.table_id COLLATE "C" ASC, r.base_record_id COLLATE "C" ASC
      `, [workspaceId, baseFileId])).rows;
      return rows.map((row) => ({ tableId: row.table_id, baseRecordId: row.base_record_id }));
    },

    async incrementRateLimit(on, workspaceId, formId, bucketKey, windowStart, now) {
      const res = await on.query<{ hit_count: number }>(`
        INSERT INTO forms_public_rate_limits (workspace_id, form_id, bucket_key, window_start, hit_count, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5)
        ON CONFLICT (workspace_id, form_id, bucket_key, window_start)
        DO UPDATE SET hit_count = forms_public_rate_limits.hit_count + 1, updated_at = excluded.updated_at
        RETURNING hit_count
      `, [workspaceId, formId, bucketKey, windowStart, now]);
      return Number(res.rows[0]?.hit_count ?? 1);
    },
    async getRateLimitCount(on, workspaceId, formId, bucketKey, windowStart) {
      const row = (await on.query<{ hit_count: number }>(
        "SELECT hit_count FROM forms_public_rate_limits WHERE workspace_id = $1 AND form_id = $2 AND bucket_key = $3 AND window_start = $4",
        [workspaceId, formId, bucketKey, windowStart],
      )).rows[0];
      return Number(row?.hit_count ?? 0);
    },
    async pruneRateLimits(on, beforeWindowStart) {
      const res = await on.query("DELETE FROM forms_public_rate_limits WHERE window_start < $1", [beforeWindowStart]);
      return res.rowCount ?? 0;
    },
    async createChallenge(on, c) {
      await on.query(
        "INSERT INTO forms_public_challenges (workspace_id, nonce, form_id, client_hash, expected_answer, expires_at, used_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [c.workspaceId, c.nonce, c.formId, c.clientHash, c.expectedAnswer, c.expiresAt, c.usedAt],
      );
    },
    async getChallenge(on, workspaceId, nonce) {
      const row = (await on.query<FormChallengeRow>(
        "SELECT * FROM forms_public_challenges WHERE workspace_id = $1 AND nonce = $2",
        [workspaceId, nonce],
      )).rows[0];
      return row ? challengeRowToStored(row) : undefined;
    },
    async consumeChallenge(on, workspaceId, nonce, formId, clientHash, answer, now) {
      const res = await on.query(`
        UPDATE forms_public_challenges SET used_at = $1
        WHERE workspace_id = $2 AND nonce = $3 AND form_id = $4 AND client_hash = $5 AND expected_answer = $6 AND used_at IS NULL AND expires_at >= $7
      `, [now, workspaceId, nonce, formId, clientHash, answer.trim(), now]);
      return (res.rowCount ?? 0) > 0;
    },
    async pruneExpiredChallenges(on, now) {
      const res = await on.query("DELETE FROM forms_public_challenges WHERE expires_at < $1 OR used_at IS NOT NULL", [now]);
      return res.rowCount ?? 0;
    },

    async createUpload(on, u) {
      await on.query(`
        INSERT INTO forms_response_uploads (
          workspace_id, id, form_id, response_id, question_id, drive_file_id, file_name, media_type, size_bytes, scan_status, uploaded_by, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      `, [
        u.workspaceId,
        u.id,
        u.formId,
        u.responseId,
        u.questionId,
        u.driveFileId,
        u.fileName,
        u.mediaType,
        u.sizeBytes,
        u.scanStatus,
        u.uploadedBy,
        u.createdAt,
      ]);
    },
    async getUpload(on, workspaceId, uploadId) {
      const row = (await on.query<FormUploadRow>("SELECT * FROM forms_response_uploads WHERE workspace_id = $1 AND id = $2", [workspaceId, uploadId])).rows[0];
      return row ? uploadRowToStored(row) : undefined;
    },
    async linkUploadsToResponse(on, workspaceId, formId, uploadIds, responseId) {
      if (!uploadIds.length) return;
      await on.query(
        "UPDATE forms_response_uploads SET response_id = $1 WHERE workspace_id = $2 AND form_id = $3 AND id = ANY($4::text[])",
        [responseId, workspaceId, formId, uploadIds],
      );
    },
    async listUploadsForForm(on, workspaceId, formId) {
      return (await on.query<FormUploadRow>(
        'SELECT * FROM forms_response_uploads WHERE workspace_id = $1 AND form_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC',
        [workspaceId, formId],
      )).rows.map(uploadRowToStored);
    },

    async getSheetSyncState(on, workspaceId, formId) {
      const row = (await on.query<FormSheetSyncRow>("SELECT * FROM forms_sheet_sync_state WHERE workspace_id = $1 AND form_id = $2", [workspaceId, formId])).rows[0];
      return row ? sheetSyncRowToStored(row) : undefined;
    },
    async putSheetSyncState(on, s) {
      await on.query(`
        INSERT INTO forms_sheet_sync_state (workspace_id, form_id, sheet_file_id, last_synced_at, synced_count, row_map_json)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, form_id)
        DO UPDATE SET sheet_file_id = excluded.sheet_file_id, last_synced_at = excluded.last_synced_at, synced_count = excluded.synced_count, row_map_json = excluded.row_map_json
      `, [s.workspaceId, s.formId, s.sheetFileId, s.lastSyncedAt, s.syncedCount, JSON.stringify(s.rowMap)]);
    },
  }, { lock: "forms" });
}
