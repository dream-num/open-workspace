import type {
  FormAnswers,
  FormPostSubmit,
  FormPublishing,
  FormQuestion,
  FormQuizConfig,
  FormSection,
  FormStatus,
  FormTheme,
  GradeStatus,
  ManualQuestionGrade,
} from "@open-workspace/forms-contracts";
import type {
  StoredForm,
  StoredFormDedupKey,
  StoredFormResponse,
  StoredFormUpload,
  StoredPublicChallenge,
  StoredSheetSyncState,
} from "@open-workspace/forms-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP56 Forms database schema (migrations 630–634 ONLY, strictly additive):
 * - 630: forms_definitions (1:1 bound to Drive form file + Univer Bases smart table file)
 * - 631: forms_dedup_keys (sealed per-form HMAC key) + forms_responses (index, dedup hash, quiz grades)
 * - 632: forms_public_rate_limits + forms_public_challenges (local single-use verification challenges)
 * - 633: forms_response_uploads (uploaded files placed into form owner's Drive folder)
 * - 634: forms_sheet_sync_state (linked spreadsheet sync metadata & row map)
 *
 * Every table declares `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`
 * so workspace deletion cascades transitively with zero orphaned rows.
 */

const migration630 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE forms_definitions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    base_file_id TEXT NOT NULL,
    table_id TEXT NOT NULL,
    table_name TEXT NOT NULL DEFAULT 'Responses',
    linked_sheet_file_id TEXT,
    upload_folder_id TEXT,
    public_token TEXT UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'closed')),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    theme_json TEXT NOT NULL,
    sections_json TEXT NOT NULL,
    questions_json TEXT NOT NULL,
    quiz_config_json TEXT NOT NULL,
    publishing_json TEXT NOT NULL,
    post_submit_json TEXT NOT NULL,
    template_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    published_at ${big},
    closed_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, file_id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, base_file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX forms_definitions_workspace ON forms_definitions (workspace_id, updated_at);
  CREATE INDEX forms_definitions_base ON forms_definitions (workspace_id, base_file_id);
  CREATE INDEX forms_definitions_public_token ON forms_definitions (public_token);
`;

const migration631 = (big: "INTEGER" | "BIGINT", real: "REAL" | "DOUBLE PRECISION") => `
  CREATE TABLE forms_dedup_keys (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    form_id TEXT NOT NULL,
    sealed_key TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, form_id),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE
  );

  CREATE TABLE forms_responses (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    form_id TEXT NOT NULL,
    base_record_id TEXT NOT NULL,
    respondent_user_id TEXT,
    dedup_hash TEXT,
    respondent_input_email TEXT,
    score_earned ${real},
    score_possible ${real},
    grade_status TEXT NOT NULL DEFAULT 'none' CHECK (grade_status IN ('none', 'auto_graded', 'pending_review', 'graded', 'released')),
    grade_released_at ${big},
    manual_grades_json TEXT NOT NULL DEFAULT '{}',
    answers_json TEXT NOT NULL,
    record_locked INTEGER NOT NULL DEFAULT 0 CHECK (record_locked IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, form_id, dedup_hash),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX forms_responses_form ON forms_responses (workspace_id, form_id, created_at);
  CREATE INDEX forms_responses_respondent ON forms_responses (workspace_id, form_id, respondent_user_id);
  CREATE INDEX forms_responses_record ON forms_responses (workspace_id, form_id, base_record_id);
`;

const migration632 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE forms_public_rate_limits (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    form_id TEXT NOT NULL,
    bucket_key TEXT NOT NULL,
    window_start ${big} NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, form_id, bucket_key, window_start),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX forms_public_rate_limits_window ON forms_public_rate_limits (window_start);

  CREATE TABLE forms_public_challenges (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    nonce TEXT NOT NULL,
    form_id TEXT NOT NULL,
    client_hash TEXT NOT NULL,
    expected_answer TEXT NOT NULL,
    expires_at ${big} NOT NULL,
    used_at ${big},
    PRIMARY KEY (workspace_id, nonce),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX forms_public_challenges_expires ON forms_public_challenges (workspace_id, expires_at);
`;

const migration633 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE forms_response_uploads (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    form_id TEXT NOT NULL,
    response_id TEXT,
    question_id TEXT NOT NULL,
    drive_file_id TEXT NOT NULL,
    file_name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size_bytes ${big} NOT NULL,
    scan_status TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('clean', 'skipped', 'rejected')),
    uploaded_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, drive_file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX forms_response_uploads_form ON forms_response_uploads (workspace_id, form_id, response_id);
`;

const migration634 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE forms_sheet_sync_state (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    form_id TEXT NOT NULL,
    sheet_file_id TEXT NOT NULL,
    last_synced_at ${big} NOT NULL,
    synced_count INTEGER NOT NULL DEFAULT 0,
    row_map_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (workspace_id, form_id),
    FOREIGN KEY (workspace_id, form_id) REFERENCES forms_definitions (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, sheet_file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
`;

export const formsMigrations: Migration[] = [
  { id: 630, name: "forms definitions bound 1:1 to smart tables (BP56)", sqlite: migration630("INTEGER"), postgres: migration630("BIGINT") },
  { id: 631, name: "forms responses and sealed anonymous HMAC dedup keys (BP56)", sqlite: migration631("INTEGER", "REAL"), postgres: migration631("BIGINT", "DOUBLE PRECISION") },
  { id: 632, name: "forms public rate limits and local challenges (BP56)", sqlite: migration632("INTEGER"), postgres: migration632("BIGINT") },
  { id: 633, name: "forms response file uploads tracking (BP56)", sqlite: migration633("INTEGER"), postgres: migration633("BIGINT") },
  { id: 634, name: "forms linked spreadsheet sync state (BP56)", sqlite: migration634("INTEGER"), postgres: migration634("BIGINT") },
];

export const formsTables = [
  "forms_definitions",
  "forms_dedup_keys",
  "forms_responses",
  "forms_public_rate_limits",
  "forms_public_challenges",
  "forms_response_uploads",
  "forms_sheet_sync_state",
] as const;

/* ---- Row types & mappers ---- */

export interface FormDefinitionRow {
  workspace_id: string;
  id: string;
  file_id: string;
  base_file_id: string;
  table_id: string;
  table_name: string;
  linked_sheet_file_id: string | null;
  upload_folder_id: string | null;
  public_token: string | null;
  status: string;
  title: string;
  description: string;
  theme_json: string;
  sections_json: string;
  questions_json: string;
  quiz_config_json: string;
  publishing_json: string;
  post_submit_json: string;
  template_id: string | null;
  version: number | string;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  published_at: number | string | null;
  closed_at: number | string | null;
}

export interface FormDedupKeyRow {
  workspace_id: string;
  form_id: string;
  sealed_key: string;
  created_at: number | string;
}

export interface FormResponseRow {
  workspace_id: string;
  id: string;
  form_id: string;
  base_record_id: string;
  respondent_user_id: string | null;
  dedup_hash: string | null;
  respondent_input_email: string | null;
  score_earned: number | string | null;
  score_possible: number | string | null;
  grade_status: string;
  grade_released_at: number | string | null;
  manual_grades_json: string;
  answers_json: string;
  record_locked: number | string;
  version: number | string;
  created_at: number | string;
  updated_at: number | string;
}

export interface FormChallengeRow {
  workspace_id: string;
  nonce: string;
  form_id: string;
  client_hash: string;
  expected_answer: string;
  expires_at: number | string;
  used_at: number | string | null;
}

export interface FormUploadRow {
  workspace_id: string;
  id: string;
  form_id: string;
  response_id: string | null;
  question_id: string;
  drive_file_id: string;
  file_name: string;
  media_type: string;
  size_bytes: number | string;
  scan_status: string;
  uploaded_by: string;
  created_at: number | string;
}

export interface FormSheetSyncRow {
  workspace_id: string;
  form_id: string;
  sheet_file_id: string;
  last_synced_at: number | string;
  synced_count: number | string;
  row_map_json: string;
}

export function formRowToStored(row: FormDefinitionRow): StoredForm {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    fileId: row.file_id,
    baseFileId: row.base_file_id,
    tableId: row.table_id,
    tableName: row.table_name,
    linkedSheetFileId: row.linked_sheet_file_id,
    uploadFolderId: row.upload_folder_id,
    publicToken: row.public_token,
    status: row.status as FormStatus,
    title: row.title,
    description: row.description,
    theme: JSON.parse(row.theme_json) as FormTheme,
    sections: JSON.parse(row.sections_json) as FormSection[],
    questions: JSON.parse(row.questions_json) as FormQuestion[],
    quizConfig: JSON.parse(row.quiz_config_json) as FormQuizConfig,
    publishing: JSON.parse(row.publishing_json) as FormPublishing,
    postSubmit: JSON.parse(row.post_submit_json) as FormPostSubmit,
    templateId: row.template_id,
    version: Number(row.version),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    publishedAt: row.published_at === null ? null : Number(row.published_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
  };
}

export function formStoredToValues(form: StoredForm) {
  return [
    form.workspaceId,
    form.id,
    form.fileId,
    form.baseFileId,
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
    form.templateId ?? null,
    form.version,
    form.createdBy,
    form.createdAt,
    form.updatedAt,
    form.publishedAt ?? null,
    form.closedAt ?? null,
  ] as const;
}

export function dedupKeyRowToStored(row: FormDedupKeyRow): StoredFormDedupKey {
  return {
    workspaceId: row.workspace_id,
    formId: row.form_id,
    sealedKey: row.sealed_key,
    createdAt: Number(row.created_at),
  };
}

export function responseRowToStored(row: FormResponseRow): StoredFormResponse {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    formId: row.form_id,
    baseRecordId: row.base_record_id,
    respondentUserId: row.respondent_user_id,
    dedupHash: row.dedup_hash,
    respondentInputEmail: row.respondent_input_email,
    scoreEarned: row.score_earned === null ? null : Number(row.score_earned),
    scorePossible: row.score_possible === null ? null : Number(row.score_possible),
    gradeStatus: row.grade_status as GradeStatus,
    gradeReleasedAt: row.grade_released_at === null ? null : Number(row.grade_released_at),
    manualGrades: JSON.parse(row.manual_grades_json) as Record<string, ManualQuestionGrade>,
    answers: JSON.parse(row.answers_json) as FormAnswers,
    recordLocked: Number(row.record_locked) === 1,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function responseStoredToValues(r: StoredFormResponse) {
  return [
    r.workspaceId,
    r.id,
    r.formId,
    r.baseRecordId,
    r.respondentUserId,
    r.dedupHash,
    r.respondentInputEmail,
    r.scoreEarned,
    r.scorePossible,
    r.gradeStatus,
    r.gradeReleasedAt,
    JSON.stringify(r.manualGrades),
    JSON.stringify(r.answers),
    r.recordLocked ? 1 : 0,
    r.version,
    r.createdAt,
    r.updatedAt,
  ] as const;
}

export function challengeRowToStored(row: FormChallengeRow): StoredPublicChallenge {
  return {
    workspaceId: row.workspace_id,
    nonce: row.nonce,
    formId: row.form_id,
    clientHash: row.client_hash,
    expectedAnswer: row.expected_answer,
    expiresAt: Number(row.expires_at),
    usedAt: row.used_at === null ? null : Number(row.used_at),
  };
}

export function uploadRowToStored(row: FormUploadRow): StoredFormUpload {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    formId: row.form_id,
    responseId: row.response_id,
    questionId: row.question_id,
    driveFileId: row.drive_file_id,
    fileName: row.file_name,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    scanStatus: row.scan_status as StoredFormUpload["scanStatus"],
    uploadedBy: row.uploaded_by,
    createdAt: Number(row.created_at),
  };
}

export function sheetSyncRowToStored(row: FormSheetSyncRow): StoredSheetSyncState {
  return {
    workspaceId: row.workspace_id,
    formId: row.form_id,
    sheetFileId: row.sheet_file_id,
    lastSyncedAt: Number(row.last_synced_at),
    syncedCount: Number(row.synced_count),
    rowMap: JSON.parse(row.row_map_json) as Record<string, number>,
  };
}
