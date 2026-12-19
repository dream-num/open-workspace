import { validationMessages } from "./form-validation.ts";
import type { EventDefinition } from "./event.ts";
import {
  evaluateFormPath,
  formQuestionTypes,
  isEmptyAnswer,
  validateFormStructure,
  validateQuestionAnswer,
  type CurrencyAnswer,
  type FormAnswers,
  type FormAnswerValue,
  type FormChoiceOption,
  type FormLineItemColumn,
  type FormQuestion,
  type FormQuestionType,
  type FormQuestionValidation,
  type FormSection,
  type FormTheme,
  type LineItemsAnswer,
  type ValidationIssue,
} from "./forms.ts";

export {
  evaluateFormPath,
  formQuestionTypes,
  validateFormStructure,
  type FormBranchTarget,
  type FormChoiceOption,
  type FormLineItemColumn,
  type FormQuestion,
  type FormQuestionType,
  type FormQuestionValidation,
  type FormSection,
  type FormTheme,
  type ValidationIssue,
} from "./forms.ts";

/*
 * Open Workspace Approvals Hub, Templates, Chains & DoA Rules (BP55 Step 2; Part B.2–B.4, C.4–C.5).
 *
 * Pure types, schemas, validation, form computation, condition evaluation, 5 Discover starter templates,
 * and the 7 declared approval events shared across server, database and client packages.
 */

export const APPROVAL_TEMPLATE_RESOURCE = "approvals.template";
export const APPROVAL_REQUEST_RESOURCE = "approvals.request";
export const APPROVAL_DELEGATE_RESOURCE = "approvals.delegate";

/** Published industry default SLA for approval timeouts (B.3a). */
export const APPROVAL_DEFAULT_REMIND_HOURS = 24;
export const APPROVAL_DEFAULT_ESCALATE_HOURS = 72;
export const APPROVAL_TIMEOUT_DEFAULT_SOURCE =
  "ServiceNow Workflow & ISO 9001 approval SLA benchmark (24h reminder, 72h escalation)";

export const approvalTemplateStatuses = ["draft", "published", "archived"] as const;
export type ApprovalTemplateStatus = (typeof approvalTemplateStatuses)[number];

export const approvalSubjectKinds = ["template", "file", "flow", "access", "agent"] as const;
export type ApprovalSubjectKind = (typeof approvalSubjectKinds)[number];

export const approvalRequestStatuses = ["pending", "returned", "approved", "declined", "withdrawn", "expired"] as const;
export type ApprovalRequestStatus = (typeof approvalRequestStatuses)[number];

export const approvalStepModes = ["any_one", "all"] as const;
export type ApprovalStepMode = (typeof approvalStepModes)[number];

export const approvalStepStatuses = [
  "waiting",
  "active",
  "approved",
  "declined",
  "returned",
  "auto_passed",
  "skipped",
  "reassigned",
] as const;
export type ApprovalStepStatus = (typeof approvalStepStatuses)[number];

export const approvalHubViews = ["awaiting_me", "sent", "decided_by_me", "copied_to_me", "all"] as const;
export type ApprovalHubView = (typeof approvalHubViews)[number];

/**
 * All 19 shared BP56 form question types plus backward-compatible BP55 legacy aliases
 * (`short_text`, `single_select`, `multi_select`, `checkbox`, `file`).
 */
export const approvalFieldTypes = [
  ...formQuestionTypes,
  "short_text",
  "single_select",
  "multi_select",
  "checkbox",
  "file",
] as const;
export type ApprovalFieldType = (typeof approvalFieldTypes)[number];

export type ApprovalLineItemColumn = FormLineItemColumn;

export interface ApprovalFormField {
  id: string;
  label: string;
  type: ApprovalFieldType;
  required?: boolean;
  description?: string;
  placeholder?: string;
  /** Supports both legacy `string[]` options and shared BP56 `FormChoiceOption[]` (with conditional branching). */
  options?: (string | FormChoiceOption)[];
  allowOther?: boolean;
  shuffleOptions?: boolean;
  min?: number;
  max?: number;
  currency?: string;
  currencyCode?: string;
  readOnly?: boolean;
  /** Optional section assignment when using multi-section branched approval forms. */
  sectionId?: string;
  order?: number;
  /** Linear scale settings (BP56 shared form engine). */
  scaleMin?: number;
  scaleMax?: number;
  scaleMinLabel?: string;
  scaleMaxLabel?: string;
  /** Rating settings (BP56 shared form engine). */
  ratingMax?: number;
  ratingIcon?: "star" | "heart" | "thumb";
  /** Grid settings (`multiple_choice_grid`, `checkbox_grid`). */
  gridRows?: { id: string; label: string }[];
  gridColumns?: { id: string; label: string }[];
  /** Date/time settings. */
  includeTime?: boolean;
  includeYear?: boolean;
  /** Shared BP56 validation rules (regex, min/max, length, email/url format, grid/file/selection caps). */
  validation?: FormQuestionValidation;
  /** For `line_items` fields: columns of each line item row (legacy alias for `lineItemColumns`). */
  columns?: ApprovalLineItemColumn[];
  /** For `line_items` fields: BP56 column definitions. */
  lineItemColumns?: FormLineItemColumn[];
  lineItemQuantityColumn?: string;
  lineItemUnitPriceColumn?: string;
  lineItemAmountColumn?: string;
  lineItemCurrency?: string;
  /** For `line_items` fields: column id whose values sum into `totalFieldId` (server-computed). */
  sumColumnId?: string;
  /** For `line_items` fields: target numeric/currency field id where the server stores the computed total. */
  totalFieldId?: string;
}

export interface ApprovalFormSchema {
  fields: ApprovalFormField[];
  /** Optional multi-page sections with conditional branching (shared BP56 form engine, Part C.3). */
  sections?: FormSection[];
  /** Optional canonical BP56 questions list (accepted interchangeably with `fields`). */
  questions?: FormQuestion[];
  /** Optional form presentation theme. */
  theme?: FormTheme;
  /** Optional field id representing the monetary amount evaluated by DoA limits and amount conditions. */
  amountFieldId?: string;
  /** Optional field id representing the currency code (ISO 4217, e.g. USD, CNY). */
  currencyFieldId?: string;
  /** Fallback currency code when `currencyFieldId` is unset. */
  defaultCurrency?: string;
}

export interface ApprovalSubmitterAudience {
  kind: "everyone" | "departments" | "groups" | "roles" | "users";
  ids?: string[];
  includeDescendants?: boolean;
}

/** All 4 B.3a chain termination rules. */
export type ApprovalChainStopRule =
  | { kind: "levels"; maxLevels: number }
  | { kind: "until_title_or_role"; untilDepartmentHead?: boolean; title?: string; roleId?: string; maxLevels?: number }
  | { kind: "until_department_level"; targetDepth: number; includeSubmitterDepartment?: boolean }
  | {
      kind: "until_approval_limit";
      source: "manager_chain" | "role_holders";
      roleId?: string;
      /** Optional ordered chain of organization roles to escalate through until approval limit covers the amount. */
      roleIds?: string[];
      currency?: string;
      /** Optional conversion rates relative to base currency (e.g. `{ USD: 1, EUR: 1.08, CNY: 0.14 }`). */
      exchangeRates?: Record<string, number>;
      maxLevels?: number;
    };

export type ApprovalTargetSpec =
  | { kind: "users"; userIds: string[] }
  | { kind: "group"; groupId: string }
  | { kind: "manager"; level?: number }
  | { kind: "manager_chain"; stopRule: ApprovalChainStopRule }
  | { kind: "organization_head" }
  | { kind: "department_head"; departmentId?: string; walkToDepth?: number }
  | { kind: "role"; roleId: string; roleName?: string; walkUntilLimit?: boolean; stopRule?: ApprovalChainStopRule }
  | { kind: "template_admins" };

export type ApprovalConditionOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains";

export type ApprovalConditionExpr =
  | { kind: "leaf"; field: string; op: ApprovalConditionOp; value: unknown }
  | { kind: "and"; conditions: ApprovalConditionExpr[] }
  | { kind: "or"; conditions: ApprovalConditionExpr[] }
  | { kind: "not"; condition: ApprovalConditionExpr };

export interface ApprovalStepSpec {
  kind: "step";
  id: string;
  label: string;
  mode: ApprovalStepMode;
  target: ApprovalTargetSpec;
  timeoutHours?: number;
}

export interface ApprovalConditionBranch {
  id: string;
  label: string;
  when: ApprovalConditionExpr;
  steps: ApprovalChainNode[];
}

export interface ApprovalBranchSpec {
  kind: "branch";
  id: string;
  label?: string;
  branches: ApprovalConditionBranch[];
  defaultSteps: ApprovalChainNode[];
}

export type ApprovalChainNode = ApprovalStepSpec | ApprovalBranchSpec;

export interface ApprovalChainSpec {
  nodes: ApprovalChainNode[];
  copyToUserIds?: string[];
  copyToRoleIds?: string[];
}

export interface ApprovalTimeoutConfig {
  remindAfterHours: number;
  escalateAfterHours: number;
  action: "escalate_next_level" | "reassign_template_admins" | "expire";
  source: string;
}

/** All 6 B.3a special cases with explicit configurable settings. */
export interface ApprovalSpecialCasesConfig {
  /** 1. Approver is submitter: skip or escalate to next level (nobody EVER approves their own request). */
  approverIsSubmitter: "skip" | "escalate_next_level";
  /** 2. Same person appears twice: approve once and subsequent steps auto-pass, recorded explicitly. */
  duplicateApprover: "auto_pass" | "require_each";
  /** 3. No approver found: climb department tree, route to template admins, or stop with actionable reason. */
  noApproverFound: "escalate_department_tree" | "route_to_template_admins" | "stop_with_reason";
  /** 4. Timeouts: reminder then escalation/reassignment/expiry with published industry default. */
  timeouts: ApprovalTimeoutConfig;
  /** 5. Away delegate: route to named delegate (and optionally consult Calendar OOO) stamped "on behalf of". */
  awayDelegate: { enabled: boolean; checkCalendarOoo: boolean };
  /** 6. Separation of duties: enforce BP57B conflicting role pairs + submitter vs any approver. */
  separationOfDuties: { enforceRoleConflicts: boolean; blockSubmitterAsApprover: boolean };
}

export interface DepartmentRouteOverride {
  departmentId: string;
  includeDescendants: boolean;
  label?: string;
  chainSpec?: ApprovalChainSpec;
  specialCases?: Partial<ApprovalSpecialCasesConfig>;
  copyToUserIds?: string[];
}

export interface ApprovalAttachment {
  fileId: string;
  name?: string;
  versionNumber?: number;
}

export interface ApprovalStepDecision {
  userId: string;
  userName?: string;
  decision: "approved" | "declined" | "returned";
  comment?: string;
  onBehalfOfUserId?: string;
  onBehalfOfName?: string;
  decidedByAgent?: { id: string; name: string; delegationId: string };
  decidedAt: number;
  via?: "web" | "chat_card" | "phone_link" | "mcp" | "cli" | "automation";
  ap3RequestId?: string;
}

export interface ApprovalResolvedStepPreview {
  stepOrder: number;
  stepSpecId: string;
  /** Original unsuffixed chain step spec ID (before `:lvl:`/`:doa:`/`:dept:`/`:until:`/`:role:` expansion) for Flows loop binding. */
  baseStepSpecId?: string;
  label: string;
  mode: ApprovalStepMode;
  target: ApprovalTargetSpec;
  approvers: {
    userId: string;
    name: string;
    email?: string;
    roleId?: string;
    roleName?: string;
    approvalLimit?: { amount: number; currency: string };
    delegatedFromUserId?: string;
    delegatedFromName?: string;
  }[];
  autoPassCandidate?: boolean;
  skippedReason?: string;
  notes?: string[];
}

export interface ApprovalRoutePreview {
  templateId: string;
  templateVersion: number;
  templateName: string;
  appliedOverrideDepartmentId?: string;
  computedValues: Record<string, unknown>;
  amount?: number;
  currency?: string;
  steps: ApprovalResolvedStepPreview[];
  copyTo: { userId: string; name: string }[];
  warnings: string[];
  blockingErrors: string[];
  /** Field issues also appear in blockingErrors for existing callers. */
  fieldErrors?: { fieldId: string; message: string }[];
}

export interface ApprovalTemplateView {
  /** Only present on list results for a caller allowed to change this template. */
  canEdit?: true;
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  status: ApprovalTemplateStatus;
  activeVersion: number;
  scopeDepartmentId: string | null;
  departmentOverrides: DepartmentRouteOverride[];
  submitterAudience: ApprovalSubmitterAudience;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
  timeoutConfig: ApprovalTimeoutConfig;
  reportingBaseFileId: string | null;
  reportingBaseTableId: string | null;
  templateAdminIds: string[];
  flowId: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  publishedAt: number | null;
}

export interface ApprovalTemplateVersionView {
  id: string;
  workspaceId: string;
  templateId: string;
  versionNumber: number;
  name: string;
  description: string;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
  timeoutConfig: ApprovalTimeoutConfig;
  departmentOverrides: DepartmentRouteOverride[];
  submitterAudience: ApprovalSubmitterAudience;
  flowId: string | null;
  createdBy: string;
  createdAt: number;
}

export interface ApprovalStepView {
  id: string;
  requestId: string;
  stepOrder: number;
  label: string;
  mode: ApprovalStepMode;
  status: ApprovalStepStatus;
  targetSpec: ApprovalTargetSpec;
  assignedUsers: {
    userId: string;
    name: string;
    roleId?: string;
    roleName?: string;
    onBehalfOfUserId?: string;
    onBehalfOfName?: string;
  }[];
  activeAt: number | null;
  dueAt: number | null;
  remindedAt: number | null;
  escalatedAt: number | null;
  decisions: ApprovalStepDecision[];
  ap3RequestId: string | null;
  notes?: string[];
}

export interface ApprovalCommentView {
  id: string;
  requestId: string;
  authorId: string;
  authorName: string;
  body: string;
  kind: "comment" | "system" | "return_note" | "resubmit_note" | "reminder";
  createdAt: number;
}

export interface ApprovalRequestDetail {
  id: string;
  workspaceId: string;
  templateId: string | null;
  templateVersion: number | null;
  templateName: string | null;
  templateSlug?: string;
  subjectKind: ApprovalSubjectKind;
  subjectRefId: string | null;
  title: string;
  requesterId: string;
  requesterName: string;
  requesterDepartmentId: string | null;
  status: ApprovalRequestStatus;
  formSchema?: ApprovalFormSchema;
  formValues: Record<string, unknown>;
  attachments: ApprovalAttachment[];
  copyTo: { userId: string; name: string }[];
  currentStepIndex: number;
  steps: ApprovalStepView[];
  comments: ApprovalCommentView[];
  resubmissionCount: number;
  canDecide: boolean;
  canReturn: boolean;
  canWithdraw: boolean;
  canResubmit: boolean;
  canAddApprover: boolean;
  canComment: boolean;
  /** Backing Flows engine workflow & live run identifiers (Part B.3). */
  flowId?: string | null;
  flowRunId?: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ApprovalHubItem {
  id: string;
  kind: ApprovalSubjectKind;
  subjectRefId: string;
  title: string;
  status: ApprovalRequestStatus;
  requester: { id: string; name: string };
  templateId?: string;
  templateName?: string;
  currentStepLabel?: string;
  amount?: number;
  currency?: string;
  summary?: string;
  canDecide: boolean;
  canReturn: boolean;
  canWithdraw: boolean;
  ap3RequestId?: string;
  fileId?: string;
  fileVersionNumber?: number;
  flowId?: string;
  flowRunId?: string;
  dueAt?: number;
  link: string;
  createdAt: number;
  updatedAt: number;
  /** Final resolution time from the request. Later comments may change updatedAt. */
  completedAt?: number;
}

export interface ApprovalRequestPage {
  items: ApprovalHubItem[];
  /** Another visible request matches the filters beyond the returned page. */
  hasMore?: boolean;
}

export interface ApprovalDelegateView {
  workspaceId: string;
  userId: string;
  userName?: string;
  delegateUserId: string;
  delegateUserName?: string;
  startsAt: number;
  endsAt: number;
  reason?: string;
  active: boolean;
  updatedAt: number;
}

export interface ApprovalAgentDelegationView {
  id: string;
  workspaceId: string;
  userId: string;
  templateId: string;
  templateName?: string;
  agentId: string | null;
  allowApprove: boolean;
  allowDecline: boolean;
  maxAmount: number | null;
  currency: string | null;
  expiresAt: number | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export function defaultTimeoutConfig(): ApprovalTimeoutConfig {
  return {
    remindAfterHours: APPROVAL_DEFAULT_REMIND_HOURS,
    escalateAfterHours: APPROVAL_DEFAULT_ESCALATE_HOURS,
    action: "escalate_next_level",
    source: APPROVAL_TIMEOUT_DEFAULT_SOURCE,
  };
}

export function defaultSpecialCases(): ApprovalSpecialCasesConfig {
  return {
    approverIsSubmitter: "escalate_next_level",
    duplicateApprover: "auto_pass",
    noApproverFound: "escalate_department_tree",
    timeouts: defaultTimeoutConfig(),
    awayDelegate: { enabled: true, checkCalendarOoo: true },
    separationOfDuties: { enforceRoleConflicts: true, blockSubmitterAsApprover: true },
  };
}

export function normalizeSpecialCases(input?: Partial<ApprovalSpecialCasesConfig>): ApprovalSpecialCasesConfig {
  const base = defaultSpecialCases();
  if (!input) return base;
  return {
    approverIsSubmitter: input.approverIsSubmitter ?? base.approverIsSubmitter,
    duplicateApprover: input.duplicateApprover ?? base.duplicateApprover,
    noApproverFound: input.noApproverFound ?? base.noApproverFound,
    timeouts: {
      remindAfterHours:
        typeof input.timeouts?.remindAfterHours === "number" && input.timeouts.remindAfterHours > 0
          ? input.timeouts.remindAfterHours
          : base.timeouts.remindAfterHours,
      escalateAfterHours:
        typeof input.timeouts?.escalateAfterHours === "number" && input.timeouts.escalateAfterHours > 0
          ? input.timeouts.escalateAfterHours
          : base.timeouts.escalateAfterHours,
      action: input.timeouts?.action ?? base.timeouts.action,
      source: input.timeouts?.source?.trim() || base.timeouts.source,
    },
    awayDelegate: {
      enabled: input.awayDelegate?.enabled ?? base.awayDelegate.enabled,
      checkCalendarOoo: input.awayDelegate?.checkCalendarOoo ?? base.awayDelegate.checkCalendarOoo,
    },
    separationOfDuties: {
      enforceRoleConflicts: input.separationOfDuties?.enforceRoleConflicts ?? base.separationOfDuties.enforceRoleConflicts,
      blockSubmitterAsApprover: true, // Hard invariant: nobody ever approves their own request.
    },
  };
}

/** Maps any approval field type (including legacy aliases) to its canonical BP56 `FormQuestionType`. */
export function toCanonicalFormQuestionType(type: ApprovalFieldType): FormQuestionType {
  switch (type) {
    case "short_text":
      return "short_answer";
    case "single_select":
      return "dropdown";
    case "multi_select":
      return "checkboxes";
    case "file":
      return "file_upload";
    case "checkbox":
      return "short_answer";
    default:
      return type;
  }
}

/** Normalizes legacy `string[]` or BP56 `FormChoiceOption[]` into canonical `FormChoiceOption[]`. */
export function normalizeFieldOptions(options?: (string | FormChoiceOption)[]): FormChoiceOption[] | undefined {
  if (!options?.length) return undefined;
  return options.map((opt, idx) =>
    typeof opt === "string"
      ? { id: `opt_${idx + 1}`, label: opt }
      : opt,
  );
}

/** Returns the effective list of `ApprovalFormField` entries whether the schema used `fields` or BP56 `questions`. */
export function approvalFormFieldsOf(schema: ApprovalFormSchema): ApprovalFormField[] {
  if (schema.fields?.length) return schema.fields;
  if (!schema.questions?.length) return [];
  return schema.questions.map((q) => ({
    id: q.id,
    label: q.title,
    type: q.type,
    required: q.required,
    ...(q.description ? { description: q.description } : {}),
    ...(q.placeholder ? { placeholder: q.placeholder } : {}),
    ...(q.readOnly ? { readOnly: q.readOnly } : {}),
    sectionId: q.sectionId,
    order: q.order,
    ...(q.options ? { options: q.options } : {}),
    ...(q.allowOther ? { allowOther: q.allowOther } : {}),
    ...(q.shuffleOptions ? { shuffleOptions: q.shuffleOptions } : {}),
    ...(q.scaleMin !== undefined ? { scaleMin: q.scaleMin } : {}),
    ...(q.scaleMax !== undefined ? { scaleMax: q.scaleMax } : {}),
    ...(q.scaleMinLabel ? { scaleMinLabel: q.scaleMinLabel } : {}),
    ...(q.scaleMaxLabel ? { scaleMaxLabel: q.scaleMaxLabel } : {}),
    ...(q.ratingMax !== undefined ? { ratingMax: q.ratingMax } : {}),
    ...(q.ratingIcon ? { ratingIcon: q.ratingIcon } : {}),
    ...(q.gridRows ? { gridRows: q.gridRows } : {}),
    ...(q.gridColumns ? { gridColumns: q.gridColumns } : {}),
    ...(q.includeTime !== undefined ? { includeTime: q.includeTime } : {}),
    ...(q.includeYear !== undefined ? { includeYear: q.includeYear } : {}),
    ...(q.currencyCode ? { currency: q.currencyCode, currencyCode: q.currencyCode } : {}),
    ...(q.lineItemColumns ? { columns: q.lineItemColumns, lineItemColumns: q.lineItemColumns } : {}),
    ...(q.lineItemQuantityColumn ? { lineItemQuantityColumn: q.lineItemQuantityColumn } : {}),
    ...(q.lineItemUnitPriceColumn ? { lineItemUnitPriceColumn: q.lineItemUnitPriceColumn } : {}),
    ...(q.lineItemAmountColumn ? { lineItemAmountColumn: q.lineItemAmountColumn, sumColumnId: q.lineItemAmountColumn } : {}),
    ...(q.lineItemCurrency ? { lineItemCurrency: q.lineItemCurrency } : {}),
    ...(q.validation ? { validation: q.validation, ...(q.validation.min !== undefined ? { min: q.validation.min } : {}), ...(q.validation.max !== undefined ? { max: q.validation.max } : {}) } : {}),
  }));
}

/** Converts an `ApprovalFormSchema` into the canonical shared BP56 `{ sections, questions, theme }` representation. */
export function toSharedFormDefinition(
  schema: ApprovalFormSchema,
): { sections: FormSection[]; questions: FormQuestion[]; theme?: FormTheme } {
  const sections: FormSection[] = schema.sections?.length
    ? schema.sections
    : [{ id: "sec-default", title: "", order: 0, nextAction: { kind: "submit" } }];
  const defaultSectionId = sections[0].id;

  if (schema.questions?.length && !schema.fields?.length) {
    return {
      sections,
      questions: schema.questions,
      ...(schema.theme ? { theme: schema.theme } : {}),
    };
  }

  const fields = approvalFormFieldsOf(schema);
  const questions: FormQuestion[] = fields.map((field, idx) => {
    const mergedValidation: FormQuestionValidation | undefined =
      field.validation || field.min !== undefined || field.max !== undefined
        ? {
            ...field.validation,
            ...(field.min !== undefined && field.validation?.min === undefined ? { min: field.min } : {}),
            ...(field.max !== undefined && field.validation?.max === undefined ? { max: field.max } : {}),
          }
        : undefined;
    const lineItemColumns = field.lineItemColumns ?? field.columns;
    const amountCol = field.lineItemAmountColumn ?? field.sumColumnId;
    return {
      id: field.id,
      sectionId: field.sectionId ?? defaultSectionId,
      order: field.order ?? idx,
      type: toCanonicalFormQuestionType(field.type),
      title: field.label,
      ...(field.description ? { description: field.description } : {}),
      ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      ...(field.readOnly ? { readOnly: field.readOnly } : {}),
      required: Boolean(field.required),
      ...(field.options?.length ? { options: normalizeFieldOptions(field.options) } : {}),
      ...(field.allowOther ? { allowOther: field.allowOther } : {}),
      ...(field.shuffleOptions ? { shuffleOptions: field.shuffleOptions } : {}),
      ...(field.scaleMin !== undefined ? { scaleMin: field.scaleMin } : {}),
      ...(field.scaleMax !== undefined ? { scaleMax: field.scaleMax } : {}),
      ...(field.scaleMinLabel ? { scaleMinLabel: field.scaleMinLabel } : {}),
      ...(field.scaleMaxLabel ? { scaleMaxLabel: field.scaleMaxLabel } : {}),
      ...(field.ratingMax !== undefined ? { ratingMax: field.ratingMax } : {}),
      ...(field.ratingIcon ? { ratingIcon: field.ratingIcon } : {}),
      ...(field.gridRows ? { gridRows: field.gridRows } : {}),
      ...(field.gridColumns ? { gridColumns: field.gridColumns } : {}),
      ...(field.includeTime !== undefined ? { includeTime: field.includeTime } : {}),
      ...(field.includeYear !== undefined ? { includeYear: field.includeYear } : {}),
      ...(field.currencyCode || field.currency ? { currencyCode: field.currencyCode ?? field.currency } : {}),
      ...(lineItemColumns ? { lineItemColumns } : {}),
      ...(field.lineItemQuantityColumn ? { lineItemQuantityColumn: field.lineItemQuantityColumn } : {}),
      ...(field.lineItemUnitPriceColumn ? { lineItemUnitPriceColumn: field.lineItemUnitPriceColumn } : {}),
      ...(amountCol ? { lineItemAmountColumn: amountCol } : {}),
      ...(field.lineItemCurrency ? { lineItemCurrency: field.lineItemCurrency } : {}),
      ...(mergedValidation ? { validation: mergedValidation } : {}),
    };
  });

  return {
    sections,
    questions,
    ...(schema.theme ? { theme: schema.theme } : {}),
  };
}

/** Validates an approval form schema's structure (sections, branch targets, safe regex patterns, duplicate IDs, URLs). */
export function validateApprovalFormStructure(schema: ApprovalFormSchema): ValidationIssue[] {
  const shared = toSharedFormDefinition(schema);
  return validateFormStructure(shared);
}

/**
 * Server-side form validation and computed total enforcement powered by the shared 19-question-type
 * form engine (`@open-workspace/core/forms`, Part C.3).
 * - Evaluates multi-section conditional branching (`evaluateFormPath`) when sections are declared.
 * - Validates all 19 question types + legacy approval aliases through the shared `validateQuestionAnswer`.
 * - Always recomputes `line_items` totals on the server so clients cannot forge totals to bypass DoA rules.
 */
export function validateAndComputeFormValues(
  schema: ApprovalFormSchema,
  rawValues: Record<string, unknown>,
  locale?: string,
): { fieldErrors: { fieldId: string; message: string }[]; values: Record<string, unknown>; errors: string[]; amount?: number; currency?: string; visitedSectionIds?: string[] } {
  const fields = approvalFormFieldsOf(schema);
  const declaredFieldIds = new Set(fields.map((f) => f.id));
  // Strictly construct `values` from declared schema field IDs so undeclared keys cannot shadow `contextData`
  // (e.g. an attacker injecting `amount: 1` or `currency: "JPY"` to bypass high-value approval branches).
  const values: Record<string, unknown> = {};
  if (rawValues && typeof rawValues === "object") {
    for (const [key, val] of Object.entries(rawValues)) {
      if (declaredFieldIds.has(key)) values[key] = val;
    }
  }
  const errors: string[] = [];
  const messages = validationMessages(locale);
  const fieldErrors: { fieldId: string; message: string }[] = [];
  function report(fieldId: string, message: string) {
    errors.push(message);
    fieldErrors.push({ fieldId, message });
  }
  const shared = toSharedFormDefinition(schema);
  const questionById = new Map(shared.questions.map((q) => [q.id, q]));
  const hasMultiSections = Boolean(schema.sections && schema.sections.length > 1);

  // 1. Evaluate multi-section conditional branching via the shared BP56 path simulator.
  const path = evaluateFormPath(shared, values as FormAnswers);
  if (path.cycleDetected) {
    errors.push(messages.cycle);
  }
  const reachable = new Set(path.reachableQuestionIds);

  // If a line_items field is reachable, its computed totalFieldId is also reachable; strip any client-supplied value
  // on computed total targets before recomputing so clients can never forge totals.
  const totalTargetIds = new Set<string>();
  for (const field of fields) {
    if (field.type === "line_items" && field.totalFieldId) {
      totalTargetIds.add(field.totalFieldId);
      delete values[field.totalFieldId];
      if (reachable.has(field.id)) reachable.add(field.totalFieldId);
    }
  }

  // Refuse non-empty answers on skipped/unreachable sections in branched approval forms.
  if (hasMultiSections) {
    for (const field of fields) {
      if (reachable.has(field.id) || totalTargetIds.has(field.id)) continue;
      if (!isEmptyAnswer(values[field.id] as FormAnswerValue | undefined)) {
        errors.push(messages.skippedField(field.label));
      }
    }
  }

  // 2. Validate `line_items` fields first through the shared validator and unconditionally overwrite server-computed totals.
  for (const field of fields) {
    if (field.type !== "line_items" || !reachable.has(field.id)) continue;
    const question = questionById.get(field.id);
    if (!question) continue;
    const rawVal = values[field.id];
    const wasArrayInput = Array.isArray(rawVal);
    const { value, issues } = validateQuestionAnswer(question, rawVal as FormAnswerValue | undefined, locale);
    for (const issue of issues) report(field.id, issue.message);
    if (value && typeof value === "object" && "rows" in value) {
      const li = value as LineItemsAnswer;
      // Preserve legacy array shape when caller passed an array for a legacy `columns` field; keep `{ rows, total }` otherwise.
      values[field.id] = wasArrayInput && field.columns && !field.lineItemColumns ? li.rows : li;
      if (field.totalFieldId) {
        values[field.totalFieldId] = li.total;
      }
    } else {
      if (wasArrayInput) values[field.id] = [];
      if (field.totalFieldId) {
        values[field.totalFieldId] = 0;
      }
    }
  }

  // 3. Validate every remaining reachable field via the shared 19-question-type validator.
  for (const field of fields) {
    if (field.type === "line_items" || !reachable.has(field.id)) continue;
    const rawVal = values[field.id];

    // Legacy single boolean checkbox field (distinct from BP56 multi-select `checkboxes`).
    if (field.type === "checkbox") {
      if (rawVal === undefined || rawVal === null || rawVal === "") {
        if (field.required) report(field.id, messages.requiredField(field.label));
      } else {
        values[field.id] = Boolean(rawVal);
      }
      continue;
    }

    // Legacy `file` field accepts either a plain file ID string OR BP56 `FileUploadAnswerItem[]`.
    if (field.type === "file" && typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (!trimmed) {
        if (field.required) report(field.id, messages.requiredField(field.label));
      } else {
        values[field.id] = trimmed;
      }
      continue;
    }

    const question = questionById.get(field.id);
    if (!question) continue;

    // Enforce non-negative currency default when min is omitted or >= 0 (matches BP55 DoA safety invariant).
    const effectiveQuestion: FormQuestion =
      question.type === "currency" && (question.validation?.min === undefined)
        ? { ...question, validation: { ...question.validation, min: 0 } }
        : question;

    const { value, issues } = validateQuestionAnswer(effectiveQuestion, rawVal as FormAnswerValue | undefined, locale);
    for (const issue of issues) report(field.id, issue.message);
    if (value === null) continue;

    if (field.type === "currency" && (typeof rawVal === "number" || typeof rawVal === "string")) {
      // Preserve primitive numeric value for legacy approval templates & numeric conditions.
      values[field.id] = (value as CurrencyAnswer).amount;
    } else {
      values[field.id] = value;
    }
  }

  let amount: number | undefined;
  let amountCurrency: string | undefined;
  if (schema.amountFieldId) {
    const rawAmount = values[schema.amountFieldId];
    if (typeof rawAmount === "number" && Number.isFinite(rawAmount)) {
      amount = rawAmount;
    } else if (rawAmount && typeof rawAmount === "object" && "amount" in rawAmount) {
      const parsed = Number((rawAmount as CurrencyAnswer).amount);
      if (Number.isFinite(parsed)) amount = parsed;
      if (typeof (rawAmount as CurrencyAnswer).currency === "string") {
        amountCurrency = (rawAmount as CurrencyAnswer).currency.trim();
      }
    } else if (rawAmount && typeof rawAmount === "object" && "total" in rawAmount) {
      const parsed = Number((rawAmount as LineItemsAnswer).total);
      if (Number.isFinite(parsed)) amount = parsed;
      if (typeof (rawAmount as LineItemsAnswer).currency === "string") {
        amountCurrency = (rawAmount as LineItemsAnswer).currency?.trim();
      }
    } else if (rawAmount !== undefined && rawAmount !== null && rawAmount !== "") {
      const parsed = Number(rawAmount);
      if (Number.isFinite(parsed)) amount = parsed;
    }
    if (amount !== undefined && amount < 0) {
      const amountField = fields.find((f) => f.id === schema.amountFieldId);
      const minBound = amountField?.validation?.min ?? amountField?.min;
      if (!amountField || minBound === undefined || minBound >= 0) {
        const msg = messages.negativeField(amountField?.label ?? schema.amountFieldId);
        if (!errors.includes(msg)) errors.push(msg);
      }
    }
  }
  const currency =
    (schema.currencyFieldId && typeof values[schema.currencyFieldId] === "string" && String(values[schema.currencyFieldId]).trim()) ||
    amountCurrency ||
    schema.defaultCurrency ||
    "USD";

  return {
    values,
    errors,
    fieldErrors,
    ...(amount !== undefined ? { amount } : {}),
    currency,
    ...(hasMultiSections ? { visitedSectionIds: path.visitedSectionIds } : {}),
  };
}

/** Maximum nesting depth allowed when evaluating approval condition trees and branch chains. */
export const MAX_APPROVAL_CHAIN_DEPTH = 16;

function toStrictFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (value && typeof value === "object") {
    if ("amount" in value) return toStrictFiniteNumber((value as CurrencyAnswer).amount);
    if ("total" in value) return toStrictFiniteNumber((value as LineItemsAnswer).total);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Evaluates a potentially nested condition expression against form values and requester context. */
export function evaluateCondition(
  expr: ApprovalConditionExpr,
  values: Record<string, unknown>,
  contextData: Record<string, unknown> = {},
  depth = 0,
): boolean {
  if (depth > MAX_APPROVAL_CHAIN_DEPTH) return false;
  if (expr.kind === "and") return expr.conditions.every((child) => evaluateCondition(child, values, contextData, depth + 1));
  if (expr.kind === "or") return expr.conditions.some((child) => evaluateCondition(child, values, contextData, depth + 1));
  if (expr.kind === "not") return !evaluateCondition(expr.condition, values, contextData, depth + 1);

  const actual = expr.field.startsWith("$")
    ? contextData[expr.field]
    : Object.hasOwn(values, expr.field)
      ? values[expr.field]
      : contextData[expr.field];
  const expected = expr.value;
  switch (expr.op) {
    case "eq":
      return actual === expected || String(actual ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
    case "neq":
      return !(actual === expected || String(actual ?? "").toLowerCase() === String(expected ?? "").toLowerCase());
    case "gt": {
      const a = toStrictFiniteNumber(actual);
      const b = toStrictFiniteNumber(expected);
      return a !== undefined && b !== undefined && a > b;
    }
    case "gte": {
      const a = toStrictFiniteNumber(actual);
      const b = toStrictFiniteNumber(expected);
      return a !== undefined && b !== undefined && a >= b;
    }
    case "lt": {
      const a = toStrictFiniteNumber(actual);
      const b = toStrictFiniteNumber(expected);
      return a !== undefined && b !== undefined && a < b;
    }
    case "lte": {
      const a = toStrictFiniteNumber(actual);
      const b = toStrictFiniteNumber(expected);
      return a !== undefined && b !== undefined && a <= b;
    }
    case "in":
      return Array.isArray(expected) && expected.some((item) => item === actual || String(item).toLowerCase() === String(actual ?? "").toLowerCase());
    case "contains":
      if (Array.isArray(actual)) return actual.includes(expected);
      return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
    default:
      return false;
  }
}

/** Flattens a conditional chain tree into the active ordered list of concrete `ApprovalStepSpec` nodes. */
export function flattenChainNodes(
  nodes: readonly ApprovalChainNode[],
  values: Record<string, unknown>,
  contextData: Record<string, unknown> = {},
  depth = 0,
): ApprovalStepSpec[] {
  if (depth > MAX_APPROVAL_CHAIN_DEPTH) return [];
  const result: ApprovalStepSpec[] = [];
  for (const node of nodes) {
    if (node.kind === "step") {
      result.push(node);
    } else if (node.kind === "branch") {
      let matched = false;
      for (const branch of node.branches) {
        if (evaluateCondition(branch.when, values, contextData, depth + 1)) {
          result.push(...flattenChainNodes(branch.steps, values, contextData, depth + 1));
          matched = true;
          break;
        }
      }
      if (!matched && node.defaultSteps?.length) {
        result.push(...flattenChainNodes(node.defaultSteps, values, contextData, depth + 1));
      }
    }
  }
  return result;
}

/** Converts an amount between currencies using configured rates (or 1:1 if same currency). */
export function convertCurrencyAmount(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  exchangeRates?: Record<string, number>,
): number | undefined {
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to) return amount;
  if (!exchangeRates) return undefined;
  const fromRate = exchangeRates[from];
  const toRate = exchangeRates[to];
  if (!fromRate || !toRate || fromRate <= 0 || toRate <= 0) return undefined;
  // Rates express value in a common base unit (e.g. USD=1, EUR=1.08, CNY=0.14).
  return (amount * fromRate) / toRate;
}

export interface ApprovalStarterTemplate {
  slug: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: "finance" | "hr" | "travel" | "procurement" | "legal";
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
}

/** The 5 built-in Discover starter templates (B.3). */
export const approvalStarterTemplates: readonly ApprovalStarterTemplate[] = [
  {
    slug: "expense-claim",
    name: "Expense claim",
    nameZh: "费用报销",
    description: "Reimburse business expenses with itemized lines and server-computed totals. Claims over 10,000 route to the department head after manager review.",
    descriptionZh: "包含明细行和服务端自动汇总金额的费用报销申请。超过 10,000 的申请在直属主管审批后由部门负责人审批。",
    category: "finance",
    formSchema: {
      amountFieldId: "totalAmount",
      currencyFieldId: "currency",
      defaultCurrency: "USD",
      fields: [
        { id: "title", label: "Expense title", type: "short_text", required: true, placeholder: "Q4 client travel reimbursement" },
        { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP", "JPY"] },
        {
          id: "items",
          label: "Expense line items",
          type: "line_items",
          required: true,
          sumColumnId: "amount",
          totalFieldId: "totalAmount",
          columns: [
            { id: "description", label: "Description", type: "text", required: true },
            { id: "category", label: "Category", type: "text", required: true },
            { id: "date", label: "Date", type: "date" },
            { id: "amount", label: "Amount", type: "currency", required: true },
          ],
        },
        { id: "totalAmount", label: "Total amount", type: "currency", readOnly: true, description: "Automatically calculated by the server from line items." },
        { id: "costCenter", label: "Cost center", type: "short_text" },
        { id: "notes", label: "Business justification", type: "paragraph" },
      ],
    },
    chainSpec: {
      nodes: [
        { id: "step-manager", kind: "step", label: "Direct manager review", mode: "any_one", target: { kind: "manager", level: 1 } },
        {
          id: "branch-high-value",
          kind: "branch",
          label: "High-value department escalation",
          branches: [
            {
              id: "over-10000",
              label: "Total over 10,000",
              when: { kind: "leaf", field: "totalAmount", op: "gt", value: 10000 },
              steps: [
                {
                  id: "step-finance-head",
                  kind: "step",
                  label: "Department head approval (over 10,000)",
                  mode: "any_one",
                  target: { kind: "department_head" },
                },
              ],
            },
          ],
          defaultSteps: [],
        },
      ],
    },
    specialCases: defaultSpecialCases(),
  },
  {
    slug: "leave-request",
    name: "Leave request",
    nameZh: "请假申请",
    description: "Request annual, sick, personal, or parental leave. Extended leave over 5 days escalates to the department head.",
    descriptionZh: "申请年假、病假、事假或育儿假。超过 5 天的休假自动升级至部门负责人审批。",
    category: "hr",
    formSchema: {
      fields: [
        { id: "leaveType", label: "Leave type", type: "single_select", required: true, options: ["Annual", "Sick", "Personal", "Parental", "Other"] },
        { id: "startDate", label: "Start date", type: "date", required: true },
        { id: "endDate", label: "End date", type: "date", required: true },
        { id: "days", label: "Total days", type: "number", required: true, min: 0.5, max: 365 },
        { id: "reason", label: "Reason & coverage plan", type: "paragraph", required: true },
      ],
    },
    chainSpec: {
      nodes: [
        { id: "step-manager", kind: "step", label: "Direct manager approval", mode: "any_one", target: { kind: "manager", level: 1 } },
        {
          id: "branch-long-leave",
          kind: "branch",
          label: "Extended leave escalation",
          branches: [
            {
              id: "over-5-days",
              label: "More than 5 days",
              when: { kind: "leaf", field: "days", op: "gt", value: 5 },
              steps: [
                { id: "step-dept-head", kind: "step", label: "Department head approval", mode: "any_one", target: { kind: "department_head" } },
              ],
            },
          ],
          defaultSteps: [],
        },
      ],
    },
    specialCases: defaultSpecialCases(),
  },
  {
    slug: "business-trip",
    name: "Business trip",
    nameZh: "出差申请",
    description: "Pre-approve travel itinerary and estimated budget. Trips above 5,000 require department head approval.",
    descriptionZh: "提前审批出差行程与预计费用。预计费用超过 5,000 时需部门负责人审批。",
    category: "travel",
    formSchema: {
      amountFieldId: "estimatedCost",
      currencyFieldId: "currency",
      defaultCurrency: "USD",
      fields: [
        { id: "destination", label: "Destination", type: "short_text", required: true },
        { id: "startDate", label: "Departure date", type: "date", required: true },
        { id: "endDate", label: "Return date", type: "date", required: true },
        { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP", "JPY"] },
        { id: "estimatedCost", label: "Estimated cost", type: "currency", required: true, min: 0 },
        { id: "purpose", label: "Trip purpose", type: "paragraph", required: true },
      ],
    },
    chainSpec: {
      nodes: [
        { id: "step-manager", kind: "step", label: "Direct manager approval", mode: "any_one", target: { kind: "manager", level: 1 } },
        {
          id: "branch-trip-cost",
          kind: "branch",
          label: "High travel budget",
          branches: [
            {
              id: "over-5000",
              label: "Estimated cost over 5,000",
              when: { kind: "leaf", field: "estimatedCost", op: "gt", value: 5000 },
              steps: [
                { id: "step-dept-head", kind: "step", label: "Department head sign-off", mode: "any_one", target: { kind: "department_head" } },
              ],
            },
          ],
          defaultSteps: [],
        },
      ],
    },
    specialCases: defaultSpecialCases(),
  },
  {
    slug: "purchase-request",
    name: "Purchase request",
    nameZh: "采购申请",
    description: "Procure goods or software with itemized pricing and Delegation of Authority (DoA) approval-limit escalation up the reporting line.",
    descriptionZh: "带明细清单与授权审批额度（DoA）自动逐级路由的采购申请，自动查找具有足够审批额度的主管或角色负责人。",
    category: "procurement",
    formSchema: {
      amountFieldId: "totalAmount",
      currencyFieldId: "currency",
      defaultCurrency: "USD",
      fields: [
        { id: "vendor", label: "Vendor name", type: "short_text", required: true },
        { id: "category", label: "Purchase category", type: "single_select", required: true, options: ["Software", "Hardware", "Services", "Office supplies", "Other"] },
        { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP", "JPY"] },
        {
          id: "items",
          label: "Purchase items",
          type: "line_items",
          required: true,
          sumColumnId: "subtotal",
          totalFieldId: "totalAmount",
          columns: [
            { id: "item", label: "Item", type: "text", required: true },
            { id: "quantity", label: "Qty", type: "number", required: true },
            { id: "subtotal", label: "Subtotal", type: "currency", required: true },
          ],
        },
        { id: "totalAmount", label: "Total purchase amount", type: "currency", readOnly: true },
        { id: "justification", label: "Business justification", type: "paragraph", required: true },
      ],
    },
    chainSpec: {
      nodes: [
        {
          id: "step-doa-chain",
          kind: "step",
          label: "DoA approval chain (until sufficient authority)",
          mode: "any_one",
          target: {
            kind: "manager_chain",
            stopRule: { kind: "until_approval_limit", source: "manager_chain", maxLevels: 5 },
          },
        },
      ],
    },
    specialCases: defaultSpecialCases(),
  },
  {
    slug: "contract-review",
    name: "Contract review",
    nameZh: "合同审批",
    description: "Contracts go to the direct manager and then the department head before signing.",
    descriptionZh: "签署前由直属主管和部门负责人依次审核合同。",
    category: "legal",
    formSchema: {
      amountFieldId: "contractValue",
      currencyFieldId: "currency",
      defaultCurrency: "USD",
      fields: [
        { id: "counterparty", label: "Counterparty", type: "short_text", required: true },
        { id: "contractType", label: "Contract type", type: "single_select", required: true, options: ["MSA", "NDA", "Order Form", "DPA", "Vendor Agreement"] },
        { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP", "JPY"] },
        { id: "contractValue", label: "Contract value", type: "currency", required: true, min: 0 },
        { id: "effectiveDate", label: "Effective date", type: "date", required: true },
        { id: "summary", label: "Key terms & risk summary", type: "paragraph", required: true },
      ],
    },
    chainSpec: {
      nodes: [
        { id: "step-manager", kind: "step", label: "Direct manager review", mode: "any_one", target: { kind: "manager", level: 1 } },
        { id: "step-dept-head", kind: "step", label: "Department head review", mode: "all", target: { kind: "department_head" } },
      ],
    },
    specialCases: defaultSpecialCases(),
  },
];

/** All 7 declared outbox events for `modules/approvals` (C.5). */
export const approvalsEvents = {
  requestCreated: {
    type: "approvals.request.created",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "A new approval request was created and entered its resolved approval chain.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "title", "requesterId", "subjectKind", "status"],
      properties: {
        requestId: { type: "string", description: "Unique approval request id." },
        templateId: { type: ["string", "null"], description: "Template id when created from an approval template." },
        templateVersion: { type: ["integer", "null"], description: "Template version locked onto the request." },
        title: { type: "string", description: "Display title of the approval request." },
        requesterId: { type: "string", description: "User id of the requester who submitted the request." },
        subjectKind: { type: "string", description: "Subject kind (template, file, flow, access, or agent)." },
        status: { type: "string", description: "Initial status of the request." },
      },
    },
  },
  requestAssigned: {
    type: "approvals.request.assigned",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "An approval request reached a chain step and was assigned to its active approvers.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "stepId", "stepOrder", "stepLabel", "assignedUserIds"],
      properties: {
        requestId: { type: "string", description: "Approval request id." },
        stepId: { type: "string", description: "Active step id." },
        stepOrder: { type: "integer", description: "Zero-based order of the assigned step." },
        stepLabel: { type: "string", description: "Human-readable label of the step." },
        assignedUserIds: { type: "array", items: { type: "string" }, description: "Approver user ids assigned to this step." },
        dueAt: { type: ["integer", "null"], description: "Optional due timestamp in ms." },
      },
    },
  },
  requestDecided: {
    type: "approvals.request.decided",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "An approver recorded an approve or decline decision on an active step of an approval request.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "stepId", "decision", "decidedBy", "status"],
      properties: {
        requestId: { type: "string", description: "Approval request id." },
        stepId: { type: "string", description: "Step id on which the decision was recorded." },
        decision: { type: "string", enum: ["approved", "declined"], description: "Decision recorded by the approver." },
        decidedBy: { type: "string", description: "User id who recorded the decision." },
        onBehalfOfUserId: { type: ["string", "null"], description: "Original approver user id when decided by an away delegate." },
        comment: { type: ["string", "null"], description: "Optional comment left by the approver." },
        status: { type: "string", description: "Request status after applying the decision." },
      },
    },
  },
  requestReturned: {
    type: "approvals.request.returned",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "An approver returned an approval request to its submitter for edits and resubmission.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "stepId", "returnedBy", "requesterId"],
      properties: {
        requestId: { type: "string", description: "Approval request id." },
        stepId: { type: "string", description: "Step id from which the request was returned." },
        returnedBy: { type: "string", description: "Approver user id who returned the request." },
        requesterId: { type: "string", description: "Submitter user id who must revise and resubmit." },
        comment: { type: ["string", "null"], description: "Feedback explaining what edits are requested." },
      },
    },
  },
  requestWithdrawn: {
    type: "approvals.request.withdrawn",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "The submitter withdrew a pending or returned approval request before completion.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "withdrawnBy"],
      properties: {
        requestId: { type: "string", description: "Approval request id." },
        withdrawnBy: { type: "string", description: "User id who withdrew the request." },
        reason: { type: ["string", "null"], description: "Optional withdrawal reason." },
      },
    },
  },
  requestCompleted: {
    type: "approvals.request.completed",
    version: 1,
    resource: APPROVAL_REQUEST_RESOURCE,
    description: "An approval request reached a terminal completed outcome (approved, declined, or expired).",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["requestId", "outcome", "requesterId", "completedAt"],
      properties: {
        requestId: { type: "string", description: "Approval request id." },
        templateId: { type: ["string", "null"], description: "Template id when created from an approval template." },
        outcome: { type: "string", enum: ["approved", "declined", "expired"], description: "Terminal outcome of the approval request." },
        requesterId: { type: "string", description: "User id of the requester." },
        completedAt: { type: "integer", description: "Completion timestamp in ms." },
      },
    },
  },
  templatePublished: {
    type: "approvals.template.published",
    version: 1,
    resource: APPROVAL_TEMPLATE_RESOURCE,
    description: "An approval template version was published for organization or department submitters.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["templateId", "slug", "name", "versionNumber", "publishedBy"],
      properties: {
        templateId: { type: "string", description: "Approval template id." },
        slug: { type: "string", description: "Stable template slug." },
        name: { type: "string", description: "Template display name." },
        versionNumber: { type: "integer", description: "Published immutable version number." },
        scopeDepartmentId: { type: ["string", "null"], description: "Department scope id when published by a department administrator, or null for org-wide." },
        publishedBy: { type: "string", description: "Administrator user id who published this version." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
