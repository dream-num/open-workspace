import type { EventDefinition } from "./event.ts";

/*
 * Shared contracts for BP54: learning data for the organization's own models (Part D, D.1-D.6).
 *
 * Principles:
 * - Facts stay in the knowledge graph and are retrieved at answer time; models are trained only on behavior
 *   (how the organization writes, which capabilities it calls in which order, what people accept and correct).
 * - Structure-only capture is ON by default (capability ids, ontology object types, outcomes, timings, producing
 *   model/provider — NEVER prompt, draft, edit or document content).
 * - Content capture is OFF by default and opted in per app and per department by an administrator, with a clear
 *   notice in Settings and self-service opt-out and erasure rights for employees.
 */

export const LEARNING_CAPTURE_KINDS = ["ai_outcome", "trajectory", "cited_qa", "org_style"] as const;
export type LearningCaptureKind = (typeof LEARNING_CAPTURE_KINDS)[number];

export const LEARNING_CAPTURE_MODES = ["structure_only", "content"] as const;
export type LearningCaptureMode = (typeof LEARNING_CAPTURE_MODES)[number];

export const LEARNING_OUTCOMES = ["accepted", "edited", "rejected", "retried", "approved", "declined"] as const;
export type LearningOutcome = (typeof LEARNING_OUTCOMES)[number];

export const LEARNING_AUDIENCES = ["org_wide", "department", "group", "private"] as const;
export type LearningAudience = (typeof LEARNING_AUDIENCES)[number];

export const LEARNING_POLICY_SCOPES = ["organization", "department"] as const;
export type LearningPolicyScope = (typeof LEARNING_POLICY_SCOPES)[number];

export const LEARNING_DATASET_KINDS = ["trajectories", "preference_pairs", "cited_qa", "org_style", "eval_set"] as const;
export type LearningDatasetKind = (typeof LEARNING_DATASET_KINDS)[number];

export const LEARNING_RELEASE_STATUSES = ["building", "in_review", "approved", "exported", "superseded"] as const;
export type LearningReleaseStatus = (typeof LEARNING_RELEASE_STATUSES)[number];

export const LEARNING_SAMPLE_REVIEW_STATUSES = ["pending", "approved", "rejected"] as const;
export type LearningSampleReviewStatus = (typeof LEARNING_SAMPLE_REVIEW_STATUSES)[number];

export const LEARNING_EXPORT_TARGETS = ["download", "s3", "huggingface", "provider_api"] as const;
export type LearningExportTarget = (typeof LEARNING_EXPORT_TARGETS)[number];

export const LEARNING_EXPORT_FORMATS = ["trl_jsonl", "openai_dpo"] as const;
export type LearningExportFormat = (typeof LEARNING_EXPORT_FORMATS)[number];

export const LEARNING_EXPORT_STATUSES = ["queued", "running", "completed", "failed"] as const;
export type LearningExportStatus = (typeof LEARNING_EXPORT_STATUSES)[number];

export const LEARNING_EVALUATION_STATUSES = ["queued", "running", "completed", "failed"] as const;
export type LearningEvaluationStatus = (typeof LEARNING_EVALUATION_STATUSES)[number];

export const LEARNING_ROLLOUT_STATUSES = ["active", "rolled_back"] as const;
export type LearningRolloutStatus = (typeof LEARNING_ROLLOUT_STATUSES)[number];

export const DEFAULT_LEARNING_EMPLOYEE_NOTICE =
  "Open Workspace records structure-only AI usage signals (capability IDs, ontology object types, acceptance/edit/rejection outcomes, and timings) by default to help improve your organization's workflows. No prompts, drafts, edits, or document contents are captured unless an administrator enables content capture for your department and app. You can opt out or request erasure at any time.";

export interface LearningCapturePolicy {
  workspace: string;
  scopeType: LearningPolicyScope;
  /** Empty string for organization scope; department id for department scope. */
  scopeId: string;
  /** '*' for all apps, or a specific app/module id such as 'copilot', 'office', 'knowledge', 'approvals'. */
  app: string;
  structureCapture: boolean;
  contentCapture: boolean;
  employeeNotice?: string;
  version: number;
  updatedAt: number;
  updatedBy: string;
}

export interface LearningUserOptOut {
  workspace: string;
  userId: string;
  structureOptOut: boolean;
  contentOptOut: boolean;
  reason?: string;
  updatedAt: number;
}

export interface LearningEmployeeNotice {
  notice: string;
  departmentId?: string;
  departmentName?: string;
  structureCaptureEnabled: boolean;
  contentCaptureEnabled: boolean;
  contentEnabledApps: string[];
  optOut: {
    structureOptOut: boolean;
    contentOptOut: boolean;
    reason?: string;
    updatedAt?: number;
  };
  erased: boolean;
}

export interface LearningApprovalStep {
  capability: string;
  decision: "approved" | "declined" | "auto";
  at: number;
}

export interface LearningTimings {
  startedAt: number;
  endedAt: number;
  durationMs: number;
  stepTimingsMs?: number[];
}

export interface LearningSensitivityTag {
  labelId: string;
  name?: string;
  restricted?: boolean;
}

export interface LearningCaptureContent {
  prompt?: string;
  draft?: string;
  edited?: string;
  answer?: string;
  question?: string;
  citations?: { resourceType: string; resourceId: string; quote?: string }[];
  toolCalls?: { id: string; capability: string; objectType?: string; arguments?: Record<string, unknown>; resultSummary?: string }[];
  templateTitle?: string;
  documentText?: string;
  systemPrompt?: string;
  rejectedCapability?: string;
  approvedCapability?: string;
}

export interface LearningCapture {
  id: string;
  workspace: string;
  kind: LearningCaptureKind;
  app: string;
  departmentId?: string;
  userId: string;
  captureMode: LearningCaptureMode;
  outcome: LearningOutcome;
  modelId?: string;
  provider?: string;
  capabilityIds: string[];
  objectTypes: string[];
  approvals: LearningApprovalStep[];
  timings: LearningTimings;
  audience: LearningAudience;
  sourceResourceType?: string;
  sourceResourceId?: string;
  sensitivityLabels: LearningSensitivityTag[];
  deletedSinceCapture: boolean;
  /** Strictly undefined in structure_only mode. */
  content?: LearningCaptureContent;
  createdAt: number;
}

export interface DeidentificationRules {
  replacePerson: boolean;
  replaceMoney: boolean;
  replaceIdentifier: boolean;
  customTypes?: string[];
}

export const DEFAULT_DEIDENTIFICATION_RULES: DeidentificationRules = {
  replacePerson: true,
  replaceMoney: true,
  replaceIdentifier: true,
};

export interface LearningDatasetDefinition {
  id: string;
  workspace: string;
  name: string;
  description: string;
  kinds: LearningDatasetKind[];
  apps: string[];
  departments: string[];
  periodStart?: number;
  periodEnd?: number;
  excludedProviders: string[];
  deidentificationRules: DeidentificationRules;
  ontologyVersion: number;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export interface LearningConsentState {
  structureCaptureDefault: boolean;
  contentCaptureEnabledScopes: { scopeType: LearningPolicyScope; scopeId: string; app: string }[];
  optedOutUsersExcluded: number;
  erasedUsersExcluded: number;
}

export interface LearningReleaseStats {
  totalCandidates: number;
  includedCount: number;
  excludedByProvider: number;
  excludedByAudience: number;
  excludedByHoldOrDeletion: number;
  excludedBySensitivity: number;
  excludedByOptOutOrErasure: number;
  approvedSamples: number;
  rejectedSamples: number;
  pendingSamples: number;
}

export interface LearningReleaseReviewer {
  userId: string;
  name: string;
  reviewedAt: number;
}

export interface LearningRelease {
  id: string;
  workspace: string;
  datasetId: string;
  releaseNumber: number;
  status: LearningReleaseStatus;
  definitionSnapshot: LearningDatasetDefinition;
  periodStart?: number;
  periodEnd?: number;
  ontologyVersion: number;
  deidentificationRules: DeidentificationRules;
  consentState: LearningConsentState;
  stats: LearningReleaseStats;
  reviewers: LearningReleaseReviewer[];
  createdAt: number;
  createdBy: string;
  approvedAt?: number;
  exportedAt?: number;
}

/** Standard Hugging Face TRL conversational message (https://huggingface.co/docs/trl/dataset_formats). */
export interface TrlToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface TrlMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: TrlToolCall[];
  tool_call_id?: string;
  name?: string;
}

/** TRL SFT / trajectory sample. */
export interface TrlConversationalSample {
  messages: TrlMessage[];
  metadata?: Record<string, unknown>;
}

/** TRL DPO preference sample with explicit prompt. */
export interface TrlPreferenceSample {
  prompt: TrlMessage[];
  chosen: TrlMessage[];
  rejected: TrlMessage[];
  metadata?: Record<string, unknown>;
}

/** OpenAI-style preference fine-tuning (DPO) sample. */
export interface OpenAiDpoSample {
  input: {
    messages: TrlMessage[];
    tools?: unknown[];
    parallel_tool_calls?: boolean;
  };
  preferred_output: TrlMessage[];
  non_preferred_output: TrlMessage[];
}

export type LearningSamplePayload =
  | { format: "trl_sft"; messages: TrlMessage[]; expected?: string; metadata?: Record<string, unknown> }
  | { format: "trl_dpo"; prompt: TrlMessage[]; chosen: TrlMessage[]; rejected: TrlMessage[]; metadata?: Record<string, unknown> };

export interface LearningReleaseSample {
  id: string;
  workspace: string;
  releaseId: string;
  sampleKind: LearningDatasetKind;
  captureId?: string;
  sourceApp: string;
  sourceDepartmentId?: string;
  captureMode: LearningCaptureMode;
  payload: LearningSamplePayload;
  placeholders: Record<string, number>;
  reviewStatus: LearningSampleReviewStatus;
  reviewedBy?: string;
  reviewedAt?: number;
  reviewNote?: string;
  createdAt: number;
}

export interface LearningReleaseContributor {
  workspace: string;
  releaseId: string;
  userId: string;
  sampleCount: number;
}

export interface LearningExportTargetConfig {
  prefix?: string;
  bucket?: string;
  endpoint?: string;
  region?: string;
  repoId?: string;
  hubUrl?: string;
  connectionId?: string;
  uploadPath?: string;
  /** Reference to sealed credential in SECRETS store; never raw secret. */
  tokenSecretRef?: string;
}

export interface LearningExportJob {
  id: string;
  workspace: string;
  releaseId: string;
  target: LearningExportTarget;
  format: LearningExportFormat;
  targetConfig: LearningExportTargetConfig;
  status: LearningExportStatus;
  taskId?: string;
  archiveKey?: string;
  archiveSize?: number;
  archiveSha256?: string;
  checksums?: Record<string, string>;
  deliveryLocation?: string;
  downloadUrl?: string;
  error?: string;
  createdAt: number;
  createdBy: string;
  completedAt?: number;
}

export interface LearningAffectedRelease {
  releaseId: string;
  datasetId: string;
  datasetName: string;
  releaseNumber: number;
  status: LearningReleaseStatus;
  exportedAt?: number;
  sampleCount: number;
}

export interface LearningErasureRecord {
  id: string;
  workspace: string;
  userId: string;
  requestedBy: string;
  reason?: string;
  affectedReleases: LearningAffectedRelease[];
  exportedReleases: LearningAffectedRelease[];
  adminNotice: string;
  capturesPurged: number;
  createdAt: number;
}

export interface LearningModelRef {
  connection: string;
  model: string;
}

export interface ModelEvaluationItem {
  sampleId: string;
  sampleKind: LearningDatasetKind;
  prompt: string;
  expected: string;
  baselineOutput: string;
  candidateOutput: string;
  baselineScore: number;
  candidateScore: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  winner: "candidate" | "baseline" | "tie";
}

export interface ModelEvaluationMetrics {
  totalItems: number;
  baselinePassRate: number;
  candidatePassRate: number;
  baselineAvgScore: number;
  candidateAvgScore: number;
  baselineAvgLatencyMs: number;
  candidateAvgLatencyMs: number;
  candidateWins: number;
  baselineWins: number;
  ties: number;
}

export interface ModelEvaluationRecord {
  id: string;
  workspace: string;
  name: string;
  releaseId: string;
  useId: string;
  baselineModel: LearningModelRef;
  candidateModel: LearningModelRef;
  status: LearningEvaluationStatus;
  metrics?: ModelEvaluationMetrics;
  items?: ModelEvaluationItem[];
  error?: string;
  createdAt: number;
  createdBy: string;
  completedAt?: number;
}

export interface ModelRolloutRule {
  id: string;
  workspace: string;
  useId: string;
  departmentId?: string;
  baselineModel: LearningModelRef;
  candidateModel: LearningModelRef;
  evaluationId?: string;
  percentage: number;
  status: LearningRolloutStatus;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
  rolledBackAt?: number;
  rolledBackBy?: string;
}

export const learningExportRoutes = {
  download: (id: string) => `/workspace-api/models/learning/exports/${encodeURIComponent(id)}/download`,
};

/**
 * Lossless conversion from a TRL DPO preference sample (`{ prompt, chosen, rejected }`)
 * to OpenAI-style preference fine-tuning shape (`{ input: { messages }, preferred_output, non_preferred_output }`).
 */
export function trlPreferenceToOpenAiDpo(sample: TrlPreferenceSample): OpenAiDpoSample {
  const cloneMessage = (message: TrlMessage): TrlMessage => ({
    role: message.role,
    content: message.content,
    ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call) => ({ id: call.id, type: call.type, function: { name: call.function.name, arguments: call.function.arguments } })) } : {}),
    ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  });
  return {
    input: {
      messages: sample.prompt.map(cloneMessage),
    },
    preferred_output: sample.chosen.map(cloneMessage),
    non_preferred_output: sample.rejected.map(cloneMessage),
  };
}

/**
 * Lossless inverse conversion from OpenAI-style DPO back to TRL DPO preference shape.
 */
export function openAiDpoToTrlPreference(sample: OpenAiDpoSample): TrlPreferenceSample {
  const cloneMessage = (message: TrlMessage): TrlMessage => ({
    role: message.role,
    content: message.content,
    ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call) => ({ id: call.id, type: call.type, function: { name: call.function.name, arguments: call.function.arguments } })) } : {}),
    ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  });
  return {
    prompt: sample.input.messages.map(cloneMessage),
    chosen: sample.preferred_output.map(cloneMessage),
    rejected: sample.non_preferred_output.map(cloneMessage),
  };
}

export const learningEvents: EventDefinition[] = [
  {
    type: "models.learning.policy.changed",
    version: 1,
    resource: "models.learning",
    description: "An organization or department changed its learning data capture policy (structure-only or content capture opt-in).",
    data: {
      type: "object",
      required: ["scopeType", "scopeId", "app", "structureCapture", "contentCapture", "version"],
      properties: {
        scopeType: { enum: [...LEARNING_POLICY_SCOPES] },
        scopeId: { type: "string" },
        app: { type: "string" },
        structureCapture: { type: "boolean" },
        contentCapture: { type: "boolean" },
        version: { type: "integer" },
      },
    },
  },
  {
    type: "models.learning.optout.changed",
    version: 1,
    resource: "models.learning",
    audience: "actor",
    flowSubjectRead: true,
    description: "A member updated their own learning data opt-out preference for structure-only or content capture.",
    data: {
      type: "object",
      required: ["userId", "structureOptOut", "contentOptOut"],
      properties: {
        userId: { type: "string" },
        structureOptOut: { type: "boolean" },
        contentOptOut: { type: "boolean" },
      },
    },
  },
  {
    type: "models.learning.dataset.changed",
    version: 1,
    resource: "models.learning",
    description: "A learning dataset definition was created, updated or deleted in the organization.",
    data: {
      type: "object",
      required: ["datasetId", "action"],
      properties: {
        datasetId: { type: "string" },
        action: { enum: ["created", "updated", "deleted"] },
      },
    },
  },
  {
    type: "models.learning.release.built",
    version: 1,
    resource: "models.learning",
    description: "A learning dataset release was built with ontology-type de-identification and placed in the human review queue.",
    data: {
      type: "object",
      required: ["releaseId", "datasetId", "releaseNumber", "includedCount", "ontologyVersion"],
      properties: {
        releaseId: { type: "string" },
        datasetId: { type: "string" },
        releaseNumber: { type: "integer" },
        includedCount: { type: "integer" },
        ontologyVersion: { type: "integer" },
      },
    },
  },
  {
    type: "models.learning.release.reviewed",
    version: 1,
    resource: "models.learning",
    description: "A human reviewer approved or rejected samples or finalized a dataset release for export.",
    data: {
      type: "object",
      required: ["releaseId", "status"],
      properties: {
        releaseId: { type: "string" },
        sampleId: { type: "string" },
        decision: { enum: ["approved", "rejected"] },
        status: { enum: [...LEARNING_RELEASE_STATUSES] },
      },
    },
  },
  {
    type: "models.learning.export.completed",
    version: 1,
    resource: "models.learning",
    description: "A queued learning dataset export package finished and was delivered to its configured target.",
    data: {
      type: "object",
      required: ["exportId", "releaseId", "target", "format", "status"],
      properties: {
        exportId: { type: "string" },
        releaseId: { type: "string" },
        target: { enum: [...LEARNING_EXPORT_TARGETS] },
        format: { enum: [...LEARNING_EXPORT_FORMATS] },
        status: { enum: [...LEARNING_EXPORT_STATUSES] },
        archiveSha256: { type: "string" },
      },
    },
  },
  {
    type: "models.learning.erasure.recorded",
    version: 1,
    resource: "models.learning",
    description: "A person's learning data erasure request was recorded, excluding future builds and listing any already-exported releases.",
    data: {
      type: "object",
      required: ["erasureId", "userId", "capturesPurged", "exportedReleaseCount"],
      properties: {
        erasureId: { type: "string" },
        userId: { type: "string" },
        capturesPurged: { type: "integer" },
        exportedReleaseCount: { type: "integer" },
      },
    },
  },
  {
    type: "models.learning.evaluation.completed",
    version: 1,
    resource: "models.learning",
    description: "A side-by-side evaluation comparing a candidate model against the baseline model completed on a fixed evaluation release.",
    data: {
      type: "object",
      required: ["evaluationId", "releaseId", "useId", "status"],
      properties: {
        evaluationId: { type: "string" },
        releaseId: { type: "string" },
        useId: { type: "string" },
        status: { enum: [...LEARNING_EVALUATION_STATUSES] },
      },
    },
  },
  {
    type: "models.learning.rollout.changed",
    version: 1,
    resource: "models.learning",
    description: "A model rollout rule for a use and department was created, adjusted or rolled back to its baseline model.",
    data: {
      type: "object",
      required: ["rolloutId", "useId", "status", "percentage"],
      properties: {
        rolloutId: { type: "string" },
        useId: { type: "string" },
        departmentId: { type: "string" },
        status: { enum: [...LEARNING_ROLLOUT_STATUSES] },
        percentage: { type: "integer" },
      },
    },
  },
];
