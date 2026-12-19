import type { FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import {
  formLayoutBlockKinds,
  formQuestionTypes,
  type CurrencyAnswer,
  type FileUploadAnswerItem,
  type FormAnswers,
  type FormAnswerValue,
  type FormBranchTarget,
  type FormChoiceOption as BaseFormChoiceOption,
  type FormLayoutBlock as BaseFormLayoutBlock,
  type FormLayoutBlockKind,
  type FormLineItemColumn,
  type FormQuestion as BaseFormQuestion,
  type FormQuestionQuiz,
  type FormQuestionType,
  type FormQuestionValidation,
  type FormSection as BaseFormSection,
  type FormTheme as BaseFormTheme,
  type LineItemsAnswer,
} from "@open-workspace/core/forms";

export {
  formLayoutBlockKinds,
  formQuestionTypes,
  type CurrencyAnswer,
  type FileUploadAnswerItem,
  type FormAnswers,
  type FormAnswerValue,
  type FormBranchTarget,
  type FormLayoutBlockKind,
  type FormLineItemColumn,
  type FormQuestionQuiz,
  type FormQuestionType,
  type FormQuestionValidation,
  type LineItemsAnswer,
};

/*
 * BP56 Forms contracts: re-exports the shared 19-question-type form engine from `@open-workspace/core/forms`
 * (shared with BP55 Approvals, Part C.3) and adds Forms-specific quizzes, 4-audience publishing settings,
 * post-submit actions, responses, and analytics summary shapes.
 */

/** End positions are exclusive UTF-16 offsets in one line of the corresponding plain text. */
export interface FormRun {
  end: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  link?: string;
}

export type FormFormat = { list?: "ol" | "ul"; runs: FormRun[] }[];
export interface FormAttachment { id: string; name: string }
export interface FormImage { url?: string; data?: string; alt?: string }

interface FormCopy {
  titleFormat?: FormFormat;
  descriptionFormat?: FormFormat;
  attachments?: FormAttachment[];
}

export interface FormChoiceOption extends BaseFormChoiceOption {
  image?: FormImage;
}

export interface FormQuestion extends BaseFormQuestion, FormCopy {
  /** The table owns this column's name, type and choices. */
  linkedField?: boolean;
  image?: FormImage;
  options?: FormChoiceOption[];
}

export interface FormLayoutBlock extends BaseFormLayoutBlock, FormCopy {
  data?: string;
}

export interface FormSection extends BaseFormSection, FormCopy {
  layoutBlocks?: FormLayoutBlock[];
}

export const textSizes = [10, 12, 14, 15, 16, 18, 20, 22, 24, 26, 28, 30, 32, 36] as const;
export type TextRole = "header" | "question" | "body";
export interface FormTheme extends BaseFormTheme {
  /** A local illustration key. External header images take precedence. */
  headerArtwork?: string | null;
  /** A static copy made by the author. A legacy header URL still takes precedence. */
  headerImageData?: string | null;
  /** Percentages of the overflow on each axis, as in CSS object-position. Defaults to the center. */
  headerPosition?: { x: number; y: number } | null;
  header?: FormCopy;
  typography?: Partial<Record<TextRole, { font?: BaseFormTheme["fontStyle"]; size?: number }>>;
}

export const FORM_KIND = "form";
export const FORM_RESOURCE_TYPE = "forms.form";
export const FORM_RESPONSE_RESOURCE_TYPE = "forms.response";
export const FORM_POLICY_RESOURCE_TYPE = "forms.policy";

export const formStatuses = ["draft", "published", "closed"] as const;
export type FormStatus = (typeof formStatuses)[number];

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
  /** Once the author picks a column, never infer additional response columns, even after removing that question. */
  mappedFieldsOnly?: boolean;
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
  questions: Omit<FormQuestion, "quiz" | "baseFieldId" | "linkedField"> & { quiz?: { points: number; showPointValues: boolean } } extends infer Q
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
  /** BP65 (W.2/W.4): AI disclosure summary when the form was AI-generated or carries AI-marked media. */
  aiDisclosure?: FileAiDisclosureSummary;
}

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
  category: "events" | "feedback" | "hr" | "operations" | "education" | "orders";
  theme: FormTheme;
  sections: FormSection[];
  questions: FormQuestion[];
  quizConfig: FormQuizConfig;
  publishing?: Partial<FormPublishing>;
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
