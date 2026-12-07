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
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteForms(database: SqliteDatabase): FormsRepository {
  const sql = (text: string) => database.prepare(text);

  const qGetForm = sql("SELECT * FROM forms_definitions WHERE workspace_id = ? AND id = ?");
  const qGetFormByFile = sql("SELECT * FROM forms_definitions WHERE workspace_id = ? AND file_id = ?");
  const qGetFormByToken = sql("SELECT * FROM forms_definitions WHERE public_token = ?");
  const qListForms = sql("SELECT * FROM forms_definitions WHERE workspace_id = ? ORDER BY updated_at DESC, id ASC");
  const qListWorkspaces = sql("SELECT DISTINCT workspace_id FROM forms_definitions ORDER BY workspace_id ASC");
  const qListFormsByBase = sql("SELECT * FROM forms_definitions WHERE workspace_id = ? AND base_file_id = ? ORDER BY created_at ASC, id ASC");
  const qInsertForm = sql(`
    INSERT INTO forms_definitions (
      workspace_id, id, file_id, base_file_id, table_id, table_name, linked_sheet_file_id, upload_folder_id,
      public_token, status, title, description, theme_json, sections_json, questions_json, quiz_config_json,
      publishing_json, post_submit_json, template_id, version, created_by, created_at, updated_at, published_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const qUpdateForm = sql(`
    UPDATE forms_definitions SET
      table_id = ?, table_name = ?, linked_sheet_file_id = ?, upload_folder_id = ?, public_token = ?,
      status = ?, title = ?, description = ?, theme_json = ?, sections_json = ?, questions_json = ?,
      quiz_config_json = ?, publishing_json = ?, post_submit_json = ?, version = ?, updated_at = ?,
      published_at = ?, closed_at = ?
    WHERE workspace_id = ? AND id = ? AND version = ?
  `);
  const qDeleteForm = sql("DELETE FROM forms_definitions WHERE workspace_id = ? AND id = ?");

  const qGetDedupKey = sql("SELECT * FROM forms_dedup_keys WHERE workspace_id = ? AND form_id = ?");
  const qPutDedupKey = sql("INSERT INTO forms_dedup_keys (workspace_id, form_id, sealed_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, form_id) DO NOTHING");

  const qGetResponse = sql("SELECT * FROM forms_responses WHERE workspace_id = ? AND id = ?");
  const qListResponses = sql("SELECT * FROM forms_responses WHERE workspace_id = ? AND form_id = ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?");
  const qCountResponses = sql("SELECT COUNT(*) AS cnt FROM forms_responses WHERE workspace_id = ? AND form_id = ?");
  const qListByRespondent = sql("SELECT * FROM forms_responses WHERE workspace_id = ? AND form_id = ? AND respondent_user_id = ? ORDER BY created_at DESC, id ASC");
  const qHasDedupHash = sql("SELECT 1 AS ok FROM forms_responses WHERE workspace_id = ? AND form_id = ? AND dedup_hash = ? LIMIT 1");
  const qInsertResponse = sql(`
    INSERT INTO forms_responses (
      workspace_id, id, form_id, base_record_id, respondent_user_id, dedup_hash, respondent_input_email,
      score_earned, score_possible, grade_status, grade_released_at, manual_grades_json, answers_json,
      record_locked, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const qUpdateResponse = sql(`
    UPDATE forms_responses SET
      respondent_input_email = ?, score_earned = ?, score_possible = ?, grade_status = ?, grade_released_at = ?,
      manual_grades_json = ?, answers_json = ?, record_locked = ?, version = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ? AND version = ?
  `);
  const qDeleteResponse = sql("DELETE FROM forms_responses WHERE workspace_id = ? AND id = ?");
  const qListLockedByBase = sql(`
    SELECT r.base_record_id
    FROM forms_responses r
    INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
    WHERE r.workspace_id = ? AND f.base_file_id = ? AND r.record_locked = 1
    GROUP BY r.base_record_id
    ORDER BY r.base_record_id ASC
  `);
  const qListLockedByBaseTable = sql(`
    SELECT r.base_record_id
    FROM forms_responses r
    INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
    WHERE r.workspace_id = ? AND f.base_file_id = ? AND f.table_id = ? AND r.record_locked = 1
    GROUP BY r.base_record_id
    ORDER BY r.base_record_id ASC
  `);
  const qListLockedByTable = sql(`
    SELECT f.table_id, r.base_record_id
    FROM forms_responses r
    INNER JOIN forms_definitions f ON f.workspace_id = r.workspace_id AND f.id = r.form_id
    WHERE r.workspace_id = ? AND f.base_file_id = ? AND r.record_locked = 1
    GROUP BY f.table_id, r.base_record_id
    ORDER BY f.table_id ASC, r.base_record_id ASC
  `);

  const qUpsertRate = sql(`
    INSERT INTO forms_public_rate_limits (workspace_id, form_id, bucket_key, window_start, hit_count, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT (workspace_id, form_id, bucket_key, window_start)
    DO UPDATE SET hit_count = hit_count + 1, updated_at = excluded.updated_at
  `);
  const qGetRate = sql("SELECT hit_count FROM forms_public_rate_limits WHERE workspace_id = ? AND form_id = ? AND bucket_key = ? AND window_start = ?");
  const qPruneRate = sql("DELETE FROM forms_public_rate_limits WHERE window_start < ?");

  const qInsertChallenge = sql(`
    INSERT INTO forms_public_challenges (workspace_id, nonce, form_id, client_hash, expected_answer, expires_at, used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const qGetChallenge = sql("SELECT * FROM forms_public_challenges WHERE workspace_id = ? AND nonce = ?");
  const qConsumeChallenge = sql(`
    UPDATE forms_public_challenges SET used_at = ?
    WHERE workspace_id = ? AND nonce = ? AND form_id = ? AND client_hash = ? AND expected_answer = ? AND used_at IS NULL AND expires_at >= ?
  `);
  const qPruneChallenges = sql("DELETE FROM forms_public_challenges WHERE expires_at < ? OR used_at IS NOT NULL");

  const qInsertUpload = sql(`
    INSERT INTO forms_response_uploads (
      workspace_id, id, form_id, response_id, question_id, drive_file_id, file_name, media_type, size_bytes, scan_status, uploaded_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const qGetUpload = sql("SELECT * FROM forms_response_uploads WHERE workspace_id = ? AND id = ?");
  const qListUploads = sql("SELECT * FROM forms_response_uploads WHERE workspace_id = ? AND form_id = ? ORDER BY created_at ASC, id ASC");

  const qGetSheetSync = sql("SELECT * FROM forms_sheet_sync_state WHERE workspace_id = ? AND form_id = ?");
  const qPutSheetSync = sql(`
    INSERT INTO forms_sheet_sync_state (workspace_id, form_id, sheet_file_id, last_synced_at, synced_count, row_map_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, form_id)
    DO UPDATE SET sheet_file_id = excluded.sheet_file_id, last_synced_at = excluded.last_synced_at, synced_count = excluded.synced_count, row_map_json = excluded.row_map_json
  `);

  return repositoryOf<FormsRepository>(database, {
    getForm: (workspaceId, formId) => {
      const row = qGetForm.get(workspaceId, formId) as FormDefinitionRow | undefined;
      return row ? formRowToStored(row) : undefined;
    },
    getFormByFileId: (workspaceId, fileId) => {
      const row = qGetFormByFile.get(workspaceId, fileId) as FormDefinitionRow | undefined;
      return row ? formRowToStored(row) : undefined;
    },
    getFormByPublicToken: (publicToken) => {
      const row = qGetFormByToken.get(publicToken) as FormDefinitionRow | undefined;
      return row ? formRowToStored(row) : undefined;
    },
    listForms: (workspaceId) => (qListForms.all(workspaceId) as FormDefinitionRow[]).map(formRowToStored),
    listWorkspacesWithForms: () => (qListWorkspaces.all() as { workspace_id: string }[]).map((r) => r.workspace_id),
    listFormsByBaseFile: (workspaceId, baseFileId) => (qListFormsByBase.all(workspaceId, baseFileId) as FormDefinitionRow[]).map(formRowToStored),
    createForm: (form) => {
      qInsertForm.run(...formStoredToValues(form));
    },
    updateForm: (form, expectedVersion) => {
      const res = qUpdateForm.run(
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
      );
      return Number(res.changes) > 0;
    },
    deleteForm: (workspaceId, formId) => Number(qDeleteForm.run(workspaceId, formId).changes) > 0,

    getDedupKey: (workspaceId, formId) => {
      const row = qGetDedupKey.get(workspaceId, formId) as FormDedupKeyRow | undefined;
      return row ? dedupKeyRowToStored(row) : undefined;
    },
    putDedupKey: (rec) => {
      qPutDedupKey.run(rec.workspaceId, rec.formId, rec.sealedKey, rec.createdAt);
    },

    getResponse: (workspaceId, responseId) => {
      const row = qGetResponse.get(workspaceId, responseId) as FormResponseRow | undefined;
      return row ? responseRowToStored(row) : undefined;
    },
    listResponses: (workspaceId, formId, opts) => {
      const limit = opts?.limit ?? 10000;
      const offset = opts?.offset ?? 0;
      return (qListResponses.all(workspaceId, formId, limit, offset) as FormResponseRow[]).map(responseRowToStored);
    },
    countResponses: (workspaceId, formId) => {
      const row = qCountResponses.get(workspaceId, formId) as { cnt: number | string } | undefined;
      return Number(row?.cnt ?? 0);
    },
    listResponsesByRespondent: (workspaceId, formId, userId) =>
      (qListByRespondent.all(workspaceId, formId, userId) as FormResponseRow[]).map(responseRowToStored),
    hasResponseByDedupHash: (workspaceId, formId, dedupHash) =>
      Boolean(qHasDedupHash.get(workspaceId, formId, dedupHash)),
    createResponse: (response) => {
      try {
        qInsertResponse.run(...responseStoredToValues(response));
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed/i.test(msg)) return false;
        throw err;
      }
    },
    updateResponse: (r, expectedVersion) => {
      const res = qUpdateResponse.run(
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
      );
      return Number(res.changes) > 0;
    },
    deleteResponse: (workspaceId, responseId) => Number(qDeleteResponse.run(workspaceId, responseId).changes) > 0,
    markResponsesLocked: (workspaceId, formId, responseIds, locked, updatedAt) => {
      if (!responseIds.length) return 0;
      const placeholders = responseIds.map(() => "?").join(", ");
      const res = database
        .prepare(`UPDATE forms_responses SET record_locked = ?, updated_at = ? WHERE workspace_id = ? AND form_id = ? AND id IN (${placeholders})`)
        .run(locked ? 1 : 0, updatedAt, workspaceId, formId, ...responseIds);
      return Number(res.changes);
    },
    listLockedBaseRecordIds: (workspaceId, baseFileId, tableId) => {
      const rows = (tableId
        ? qListLockedByBaseTable.all(workspaceId, baseFileId, tableId)
        : qListLockedByBase.all(workspaceId, baseFileId)) as { base_record_id: string }[];
      return rows.map((row) => row.base_record_id);
    },
    listLockedBaseRecordsByTable: (workspaceId, baseFileId) => {
      const rows = qListLockedByTable.all(workspaceId, baseFileId) as { table_id: string; base_record_id: string }[];
      return rows.map((row) => ({ tableId: row.table_id, baseRecordId: row.base_record_id }));
    },

    incrementRateLimit: (workspaceId, formId, bucketKey, windowStart, now) => {
      qUpsertRate.run(workspaceId, formId, bucketKey, windowStart, now);
      const row = qGetRate.get(workspaceId, formId, bucketKey, windowStart) as { hit_count: number } | undefined;
      return Number(row?.hit_count ?? 1);
    },
    getRateLimitCount: (workspaceId, formId, bucketKey, windowStart) => {
      const row = qGetRate.get(workspaceId, formId, bucketKey, windowStart) as { hit_count: number } | undefined;
      return Number(row?.hit_count ?? 0);
    },
    pruneRateLimits: (beforeWindowStart) => Number(qPruneRate.run(beforeWindowStart).changes),
    createChallenge: (c) => {
      qInsertChallenge.run(c.workspaceId, c.nonce, c.formId, c.clientHash, c.expectedAnswer, c.expiresAt, c.usedAt);
    },
    getChallenge: (workspaceId, nonce) => {
      const row = qGetChallenge.get(workspaceId, nonce) as FormChallengeRow | undefined;
      return row ? challengeRowToStored(row) : undefined;
    },
    consumeChallenge: (workspaceId, nonce, formId, clientHash, answer, now) => {
      const res = qConsumeChallenge.run(now, workspaceId, nonce, formId, clientHash, answer.trim(), now);
      return Number(res.changes) > 0;
    },
    pruneExpiredChallenges: (now) => Number(qPruneChallenges.run(now).changes),

    createUpload: (u) => {
      qInsertUpload.run(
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
      );
    },
    getUpload: (workspaceId, uploadId) => {
      const row = qGetUpload.get(workspaceId, uploadId) as FormUploadRow | undefined;
      return row ? uploadRowToStored(row) : undefined;
    },
    linkUploadsToResponse: (workspaceId, formId, uploadIds, responseId) => {
      if (!uploadIds.length) return;
      const placeholders = uploadIds.map(() => "?").join(", ");
      database
        .prepare(`UPDATE forms_response_uploads SET response_id = ? WHERE workspace_id = ? AND form_id = ? AND id IN (${placeholders})`)
        .run(responseId, workspaceId, formId, ...uploadIds);
    },
    listUploadsForForm: (workspaceId, formId) =>
      (qListUploads.all(workspaceId, formId) as FormUploadRow[]).map(uploadRowToStored),

    getSheetSyncState: (workspaceId, formId) => {
      const row = qGetSheetSync.get(workspaceId, formId) as FormSheetSyncRow | undefined;
      return row ? sheetSyncRowToStored(row) : undefined;
    },
    putSheetSyncState: (s) => {
      qPutSheetSync.run(s.workspaceId, s.formId, s.sheetFileId, s.lastSyncedAt, s.syncedCount, JSON.stringify(s.rowMap));
    },
  });
}
