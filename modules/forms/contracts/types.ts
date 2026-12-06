/*
 * BP56 Forms contracts: all 19 question types (12 Google Forms + 7 Open Workspace types), layout items,
 * multi-page sections with conditional branching, validation rules, quizzes, 4-audience publishing settings,
 * themes, post-submit actions, responses, and analytics summary shapes.
 */

export const FORM_KIND = "form";
export const FORM_RESOURCE_TYPE = "forms.form";
export const FORM_RESPONSE_RESOURCE_TYPE = "forms.response";
export const FORM_POLICY_RESOURCE_TYPE = "forms.policy";

export const formStatuses = ["draft", "published", "closed"] as const;
export type FormStatus = (typeof formStatuses)[number];

/** All 19 supported question types (12 Google Forms + 7 Open Workspace types). */
export const formQuestionTypes = [
  "short_answer",
  "paragraph",
  "multiple_choice",
  "checkboxes",
  "dropdown",
  "linear_scale",
  "rating",
  "multiple_choice_grid",
  "checkbox_grid",
  "date",
  "time",
  "file_upload",
  "person",
  "department",
  "number",
  "currency",
  "email",
  "phone",
  "line_items",
] as const;
export type FormQuestionType = (typeof formQuestionTypes)[number];

export const formLayoutBlockKinds = ["section_title", "description", "image", "video"] as const;
export type FormLayoutBlockKind = (typeof formLayoutBlockKinds)[number];

export interface FormLayoutBlock {
  id: string;
  kind: FormLayoutBlockKind;
  title?: string;
  description?: string;
  url?: string;
  alt?: string;
  caption?: string;
  /** Display order interleaved with questions inside the section. */
  order: number;
}

export type FormBranchTarget =
  | { kind: "continue" }
  | { kind: "submit" }
  | { kind: "goto"; sectionId: string };

export interface FormSection {
  id: string;
  title: string;
  description?: string;
  order: number;
  /** Where the respondent goes after completing this section when no choice question overrides it. */
  nextAction: FormBranchTarget;
  /** Layout-only blocks inside this section (never mapped to smart table fields). */
  layoutBlocks?: FormLayoutBlock[];
}

export interface FormChoiceOption {
  id: string;
  label: string;
  /** Optional conditional branch for `multiple_choice` and `dropdown` questions ("go to section based on answer"). */
  branch?: FormBranchTarget;
}

export interface FormLineItemColumn {
  id: string;
  label: string;
  type: "text" | "number" | "currency";
  required?: boolean;
}

export interface FormQuestionValidation {
  min?: number;
  max?: number;
  integerOnly?: boolean;
  minLength?: number;
  maxLength?: number;
  /** ReDoS-guarded regular expression pattern validated on both client and server. */
  pattern?: string;
  patternMessage?: string;
  format?: "email" | "url";
  minSelected?: number;
  maxSelected?: number;
  requireOnePerRow?: boolean;
  minRows?: number;
  maxRows?: number;
  allowedExtensions?: string[];
  maxFileSizeMb?: number;
  maxFiles?: number;
}

export interface FormQuestionQuiz {
  points: number;
  /** Correct answer(s) for auto-grading; omitted for manually graded open questions (e.g., paragraph). */
  correctAnswers?: string[] | number | Record<string, string | string[]>;
  correctFeedback?: string;
  incorrectFeedback?: string;
  manualGrading?: boolean;
}

export interface FormQuestion {
  id: string;
  sectionId: string;
  order: number;
  type: FormQuestionType;
  title: string;
  description?: string;
  required: boolean;
  /** Bound Univer Bases smart table field ID (1:1 mapping). */
  baseFieldId?: string;
  /** Options for multiple_choice, checkboxes, dropdown. */
  options?: FormChoiceOption[];
  allowOther?: boolean;
  shuffleOptions?: boolean;
  /** Linear scale settings. */
  scaleMin?: number;
  scaleMax?: number;
  scaleMinLabel?: string;
  scaleMaxLabel?: string;
  /** Rating settings. */
  ratingMax?: number;
  ratingIcon?: "star" | "heart" | "thumb";
  /** Grid settings (multiple_choice_grid, checkbox_grid). */
  gridRows?: { id: string; label: string }[];
  gridColumns?: { id: string; label: string }[];
  /** Date/time settings. */
  includeTime?: boolean;
  includeYear?: boolean;
  /** Currency settings. */
  currencyCode?: string;
  /** Line items table settings (server always recomputes `total`). */
  lineItemColumns?: FormLineItemColumn[];
  lineItemQuantityColumn?: string;
  lineItemUnitPriceColumn?: string;
  lineItemAmountColumn?: string;
  lineItemCurrency?: string;
  /** Validation rules enforced on client and server. */
  validation?: FormQuestionValidation;
  /** Quiz answer key & points (stripped from respondent/public views before release). */
  quiz?: FormQuestionQuiz;
}

export interface FormTheme {
  accentColor: string;
  backgroundColor: string;
  headerImageUrl?: string;
  fontStyle?: "default" | "formal" | "playful";
}

export interface FormQuizConfig {
  enabled: boolean;
  releaseMode: "immediately" | "after_review";
  showMissedQuestions: boolean;
  showCorrectAnswers: boolean;
  showPointValues: boolean;
  defaultPoints?: number;
  /** Uses Univer Bases record permissions to lock submitted response records read-only when graded. */
  lockRecordsOnGrade?: boolean;
}

export const formAudienceKinds = [
  "organization",
  "users",
  "groups",
  "org_roles",
  "departments",
  "public",
] as const;
export type FormAudienceKind = (typeof formAudienceKinds)[number];

export interface FormDepartmentTarget {
  departmentId: string;
  includeDescendants: boolean;
}

export interface FormAudience {
  kind: FormAudienceKind;
  userIds?: string[];
  groupIds?: string[];
  orgRoleIds?: string[];
  departments?: FormDepartmentTarget[];
}

export const identityCollectionModes = ["verified", "respondent_input", "do_not_collect"] as const;
export type IdentityCollectionMode = (typeof identityCollectionModes)[number];

export interface FormPublishing {
  audience: FormAudience;
  collectIdentity: IdentityCollectionMode;
  /** Signed-in organization members submit without exposing identity to readers; 1-response dedup uses keyed HMAC-SHA256. */
  anonymousInternal: boolean;
  limitOneResponse: boolean;
  allowEditAfterSubmit: boolean;
  acceptingResponses: boolean;
  shuffleQuestions?: boolean;
  closingAt?: number | null;
  maxResponses?: number | null;
  notifyOwners: boolean;
  /** Explicit allowlist of visible question IDs permitted in prefilled links; if omitted, all visible non-upload questions are allowed. */
  prefillableQuestionIds?: string[];
}

export interface FormPostSubmit {
  confirmationMessage: string;
  sendCopyToRespondent: boolean;
  showSubmitAnother: boolean;
}

export interface FormDefinition {
  id: string;
  workspaceId: string;
  fileId: string;
  baseFileId: string;
  tableId: string;
  tableName: string;
  linkedSheetFileId?: string | null;
  uploadFolderId?: string | null;
  publicToken?: string | null;
  status: FormStatus;
  title: string;
  description: string;
  theme: FormTheme;
  sections: FormSection[];
  questions: FormQuestion[];
  quizConfig: FormQuizConfig;
  publishing: FormPublishing;
  postSubmit: FormPostSubmit;
  templateId?: string | null;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  publishedAt?: number | null;
  closedAt?: number | null;
}

/** Sanitized form view returned to respondents (never includes quiz correctAnswers or internal storage IDs for public callers). */
export interface RespondentFormView {
  id: string;
  title: string;
  description: string;
  status: FormStatus;
  acceptingResponses: boolean;
  requiresSignIn: boolean;
  signInReasons: string[];
  theme: FormTheme;
  sections: FormSection[];
  questions: Omit<FormQuestion, "quiz" | "baseFieldId"> & { quiz?: { points: number; showPointValues: boolean } } extends infer Q
    ? Q[]
    : never;
  quizEnabled: boolean;
  showPointValues: boolean;
  collectIdentity: IdentityCollectionMode;
  anonymousInternal: boolean;
  limitOneResponse: boolean;
  allowEditAfterSubmit: boolean;
  shuffleQuestions: boolean;
  closingAt?: number | null;
  maxResponses?: number | null;
  prefillableQuestionIds?: string[];
  postSubmit: FormPostSubmit;
  challengeRequired?: boolean;
  challenge?: PublicChallengePayload;
}

export interface CurrencyAnswer {
  amount: number;
  currency: string;
}

export interface FileUploadAnswerItem {
  uploadId: string;
  driveFileId: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
}

export interface LineItemsAnswer {
  rows: Record<string, string | number>[];
  /** Always recomputed by the server; client-supplied totals are ignored. */
  total: number;
  currency?: string;
}

export type FormAnswerValue =
  | string
  | number
  | boolean
  | string[]
  | Record<string, string | string[]>
  | CurrencyAnswer
  | FileUploadAnswerItem[]
  | LineItemsAnswer
  | null;

export type FormAnswers = Record<string, FormAnswerValue>;

export const gradeStatuses = ["none", "auto_graded", "pending_review", "graded", "released"] as const;
export type GradeStatus = (typeof gradeStatuses)[number];

export interface ManualQuestionGrade {
  points: number;
  feedback?: string;
  gradedBy?: string;
  gradedAt?: number;
}

export interface QuestionGradeOutcome {
  questionId: string;
  pointsEarned: number;
  pointsPossible: number;
  correct?: boolean;
  manualPending?: boolean;
  feedback?: string;
  correctAnswers?: string[] | number | Record<string, string | string[]>;
}

export interface FormResponseView {
  id: string;
  workspaceId?: string;
  formId: string;
  baseRecordId?: string;
  /** Always null when anonymousInternal is true or public unauthenticated. */
  respondentUserId: string | null;
  respondentName?: string | null;
  respondentEmail?: string | null;
  respondentInputEmail?: string | null;
  answers: FormAnswers;
  scoreEarned?: number | null;
  scorePossible?: number | null;
  gradeStatus: GradeStatus;
  gradeReleasedAt?: number | null;
  manualGrades?: Record<string, ManualQuestionGrade>;
  questionGrades?: QuestionGradeOutcome[];
  recordLocked: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicChallengePayload {
  nonce: string;
  prompt: string;
  token: string;
  expiresAt: number;
}

export interface PublicChallengeSubmission {
  nonce: string;
  token: string;
  answer: string;
}

export interface QuestionSummaryStats {
  questionId: string;
  title: string;
  type: FormQuestionType;
  answeredCount: number;
  distribution?: { label: string; count: number; percent: number }[];
  numeric?: { min: number; max: number; average: number; sum: number };
  gridDistribution?: Record<string, Record<string, number>>;
  recentText?: string[];
}

export interface FormResponseSummary {
  formId: string;
  totalResponses: number;
  acceptingResponses: boolean;
  quizSummary?: {
    averageScore: number;
    medianScore: number;
    minScore: number;
    maxScore: number;
    possibleScore: number;
    gradedCount: number;
    pendingReviewCount: number;
    releasedCount: number;
  };
  questions: QuestionSummaryStats[];
}

export interface EffectiveFormsPolicy {
  publicAllowed: { value: boolean; source: string; locked?: boolean };
  anonymousAllowed: { value: boolean; source: string; locked?: boolean };
  externalUploadsAllowed: { value: boolean; source: string; locked?: boolean };
  uploadMaxBytes: { value: number; source: string; locked?: boolean };
  retentionDefaultDays: { value: number; source: string; locked?: boolean };
  publicRateLimitPerIpPerMinute: number;
  publicRateLimitPerFormPerMinute: number;
  publicChallengeAfter: number;
}

export interface FormTemplateDefinition {
  id: string;
  name: string;
  zhName: string;
  description: string;
  zhDescription: string;
  category: "events" | "feedback" | "hr" | "operations" | "education";
  theme: FormTheme;
  sections: FormSection[];
  questions: FormQuestion[];
  quizConfig: FormQuizConfig;
  postSubmit: FormPostSubmit;
}

export const defaultTheme = (): FormTheme => ({
  accentColor: "#673ab7",
  backgroundColor: "#f0ebf8",
  fontStyle: "default",
});

export const defaultQuizConfig = (): FormQuizConfig => ({
  enabled: false,
  releaseMode: "immediately",
  showMissedQuestions: true,
  showCorrectAnswers: true,
  showPointValues: true,
  defaultPoints: 1,
  lockRecordsOnGrade: true,
});

export const defaultPublishing = (): FormPublishing => ({
  audience: { kind: "organization" },
  collectIdentity: "verified",
  anonymousInternal: false,
  limitOneResponse: false,
  allowEditAfterSubmit: false,
  acceptingResponses: true,
  shuffleQuestions: false,
  closingAt: null,
  maxResponses: null,
  notifyOwners: true,
});

export const defaultPostSubmit = (): FormPostSubmit => ({
  confirmationMessage: "Your response has been recorded.",
  sendCopyToRespondent: false,
  showSubmitAnother: true,
});

/**
 * Evaluates Google Forms mandatory sign-in rules (BP56 C.3, Part F, S3-L2):
 * Any of `limitOneResponse`, `allowEditAfterSubmit`, `collectIdentity === "verified"`,
 * `anonymousInternal`, `file_upload`, `person`, or `department` questions requires sign-in
 * and refuses unauthenticated access.
 */
export function evaluateSignInRequirement(form: Pick<FormDefinition, "publishing" | "questions">): {
  required: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (form.publishing.limitOneResponse) reasons.push("limit_one_response");
  if (form.publishing.allowEditAfterSubmit) reasons.push("allow_edit_after_submit");
  if (form.publishing.collectIdentity === "verified") reasons.push("verified_identity");
  if (form.publishing.anonymousInternal) reasons.push("anonymous_internal");
  if (form.questions.some((q) => q.type === "file_upload")) reasons.push("file_upload_question");
  if (form.questions.some((q) => q.type === "person" || q.type === "department")) reasons.push("directory_question");
  return { required: reasons.length > 0, reasons };
}
