import type {
  FormAnswers,
  FormDefinition,
  GradeStatus,
  ManualQuestionGrade,
} from "@open-workspace/forms-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository interface for `modules/forms` (BP56; migrations 630–634).
 * SQL lives strictly in `platform/database/src/{schema,sqlite,postgres}/forms.ts`.
 */

export type StoredForm = FormDefinition;

export interface StoredFormDedupKey {
  workspaceId: string;
  formId: string;
  sealedKey: string;
  createdAt: number;
}

export interface StoredFormResponse {
  id: string;
  workspaceId: string;
  formId: string;
  baseRecordId: string;
  /** NULL for anonymous internal and public unauthenticated submissions. */
  respondentUserId: string | null;
  /** Keyed HMAC-SHA256 for internal anonymous one-response dedup; NULL otherwise. */
  dedupHash: string | null;
  respondentInputEmail: string | null;
  scoreEarned: number | null;
  scorePossible: number | null;
  gradeStatus: GradeStatus;
  gradeReleasedAt: number | null;
  manualGrades: Record<string, ManualQuestionGrade>;
  answers: FormAnswers;
  recordLocked: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredPublicChallenge {
  workspaceId: string;
  nonce: string;
  formId: string;
  clientHash: string;
  expectedAnswer: string;
  expiresAt: number;
  usedAt: number | null;
}

export interface StoredFormUpload {
  id: string;
  workspaceId: string;
  formId: string;
  responseId: string | null;
  questionId: string;
  driveFileId: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  scanStatus: "clean" | "skipped" | "rejected";
  uploadedBy: string;
  createdAt: number;
}

export interface StoredSheetSyncState {
  workspaceId: string;
  formId: string;
  sheetFileId: string;
  lastSyncedAt: number;
  syncedCount: number;
  rowMap: Record<string, number>;
}

export interface FormsRepository {
  atomically<T>(work: (store: FormsRepository) => Promise<T>): Promise<T>;

  // Form definitions (migration 630)
  getForm(workspaceId: string, formId: string): Promise<StoredForm | undefined>;
  getFormByFileId(workspaceId: string, fileId: string): Promise<StoredForm | undefined>;
  getFormByPublicToken(publicToken: string): Promise<StoredForm | undefined>;
  listForms(workspaceId: string): Promise<StoredForm[]>;
  listWorkspacesWithForms(): Promise<string[]>;
  listFormsByBaseFile(workspaceId: string, baseFileId: string): Promise<StoredForm[]>;
  createForm(form: StoredForm): Promise<void>;
  updateForm(form: StoredForm, expectedVersion: number): Promise<boolean>;
  deleteForm(workspaceId: string, formId: string): Promise<boolean>;

  // Anonymous HMAC dedup keys (migration 631)
  getDedupKey(workspaceId: string, formId: string): Promise<StoredFormDedupKey | undefined>;
  putDedupKey(record: StoredFormDedupKey): Promise<void>;

  // Form responses (migration 631)
  getResponse(workspaceId: string, responseId: string): Promise<StoredFormResponse | undefined>;
  listResponses(workspaceId: string, formId: string, options?: { limit?: number; offset?: number }): Promise<StoredFormResponse[]>;
  countResponses(workspaceId: string, formId: string): Promise<number>;
  listResponsesByRespondent(workspaceId: string, formId: string, userId: string): Promise<StoredFormResponse[]>;
  hasResponseByDedupHash(workspaceId: string, formId: string, dedupHash: string): Promise<boolean>;
  /** Inserts a response; returns false if the unique (workspace_id, form_id, dedup_hash) constraint collides. */
  createResponse(response: StoredFormResponse): Promise<boolean>;
  updateResponse(response: StoredFormResponse, expectedVersion: number): Promise<boolean>;
  deleteResponse(workspaceId: string, responseId: string): Promise<boolean>;
  markResponsesLocked(workspaceId: string, formId: string, responseIds: string[], locked: boolean, updatedAt: number): Promise<number>;
  /** Authoritative locked base record IDs for a smart table (checked by office.base.write/reshape & collaboration). */
  listLockedBaseRecordIds(workspaceId: string, baseFileId: string, tableId?: string): Promise<string[]>;
  /** Authoritative locked base record IDs grouped by table ID for structural collaboration enforcement. */
  listLockedBaseRecordsByTable(workspaceId: string, baseFileId: string): Promise<{ tableId: string; baseRecordId: string }[]>;

  // Public rate limits & single-use local challenges (migration 632)
  incrementRateLimit(workspaceId: string, formId: string, bucketKey: string, windowStart: number, now: number): Promise<number>;
  getRateLimitCount(workspaceId: string, formId: string, bucketKey: string, windowStart: number): Promise<number>;
  pruneRateLimits(beforeWindowStart: number): Promise<number>;
  createChallenge(challenge: StoredPublicChallenge): Promise<void>;
  getChallenge(workspaceId: string, nonce: string): Promise<StoredPublicChallenge | undefined>;
  consumeChallenge(workspaceId: string, nonce: string, formId: string, clientHash: string, answer: string, now: number): Promise<boolean>;
  pruneExpiredChallenges(now: number): Promise<number>;

  // File uploads tracking (migration 633)
  createUpload(upload: StoredFormUpload): Promise<void>;
  getUpload(workspaceId: string, uploadId: string): Promise<StoredFormUpload | undefined>;
  linkUploadsToResponse(workspaceId: string, formId: string, uploadIds: string[], responseId: string): Promise<void>;
  listUploadsForForm(workspaceId: string, formId: string): Promise<StoredFormUpload[]>;

  // Linked spreadsheet sync state (migration 634)
  getSheetSyncState(workspaceId: string, formId: string): Promise<StoredSheetSyncState | undefined>;
  putSheetSyncState(state: StoredSheetSyncState): Promise<void>;
}

export const FORMS_REPOSITORY = token<FormsRepository>("forms.repository", "persistent store for Forms definitions, responses, dedup keys, rate limits, challenges, uploads, and sheet sync state");
