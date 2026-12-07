import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Supplementary Requirement X (BP69; decision 0082) — Feedback on Every AI Output.
 * Shared contracts, runtime validators, JSON Schemas, and declared workspace events.
 */

export const FEEDBACK_RESOURCE = "copilot.feedback";
export const FEEDBACK_REQUEST_RESOURCE = "copilot.feedback_request";

export const feedbackVerdicts = ["good", "bad", "problem"] as const;
export type FeedbackVerdict = (typeof feedbackVerdicts)[number];

export const feedbackReasons = [
  "inaccurate",
  "out_of_date",
  "missing_sources",
  "not_what_i_asked",
  "unsafe_or_inappropriate",
  "tone_or_style",
  "other",
] as const;
export type FeedbackReason = (typeof feedbackReasons)[number];

export const feedbackLevels = [0, 1, 2, 3] as const;
export type FeedbackLevel = (typeof feedbackLevels)[number];

export const feedbackChannels = [
  "page",
  "mcp",
  "cli",
  "flow",
  "slack",
  "feishu",
  "dingtalk",
  "wecom",
  "teams",
  "google_chat",
  "discord",
  "ag_ui",
] as const;
export type FeedbackChannel = (typeof feedbackChannels)[number];

export const feedbackOutputKinds = [
  "copilot_answer",
  "gem",
  "research_report",
  "meeting_minutes",
  "generated_doc",
  "generated_image",
  "generated_slide",
  "proactive_message",
  "chat_platform_reply",
  "inline_completion",
  "auto_summary",
  "caption",
  "live_translation",
  "search_result",
  "pending_change",
  "approval_summary",
  "proposed_flow",
  "proposed_skill",
] as const;
export type FeedbackOutputKind = (typeof feedbackOutputKinds)[number];

export const implicitFeedbackSignals = [
  "copied",
  "inserted",
  "regenerated",
  "re_asked",
  "abandoned",
] as const;
export type ImplicitFeedbackSignal = (typeof implicitFeedbackSignals)[number];

export const feedbackSignalWeights = ["low", "medium", "high"] as const;
export type FeedbackSignalWeight = (typeof feedbackSignalWeights)[number];

/** Default weights for extended X.2 implicit feedback signals stored alongside N.6/BP54 captures. */
export const IMPLICIT_SIGNAL_DEFAULT_WEIGHTS: Readonly<Record<ImplicitFeedbackSignal, FeedbackSignalWeight>> = {
  copied: "medium",
  inserted: "high",
  regenerated: "high",
  re_asked: "high",
  abandoned: "low",
};

export const feedbackRequestTargetKinds = ["feature", "task", "skill", "release_rollout"] as const;
export type FeedbackRequestTargetKind = (typeof feedbackRequestTargetKinds)[number];

export const feedbackRequestStatuses = ["active", "stopped", "ended"] as const;
export type FeedbackRequestStatus = (typeof feedbackRequestStatuses)[number];

export const feedbackPromptStatuses = ["shown", "answered", "dismissed"] as const;
export type FeedbackPromptStatus = (typeof feedbackPromptStatuses)[number];

export const feedbackEvalCandidateStates = ["none", "offered", "accepted", "dismissed"] as const;
export type FeedbackEvalCandidateState = (typeof feedbackEvalCandidateStates)[number];

/** Hard platform limits for Level 3 feedback requests (X.1; cannot be overridden upward by request config). */
export const FEEDBACK_REQUEST_MAX_PER_DAY = 1;
export const FEEDBACK_NOTE_MAX_LENGTH = 2000;
export const FEEDBACK_QUESTION_MAX_LENGTH = 400;

export function isFeedbackVerdict(value: unknown): value is FeedbackVerdict {
  return typeof value === "string" && (feedbackVerdicts as readonly string[]).includes(value);
}

export function isFeedbackReason(value: unknown): value is FeedbackReason {
  return typeof value === "string" && (feedbackReasons as readonly string[]).includes(value);
}

export function isFeedbackLevel(value: unknown): value is FeedbackLevel {
  return typeof value === "number" && (feedbackLevels as readonly number[]).includes(value);
}

export function isFeedbackChannel(value: unknown): value is FeedbackChannel {
  return typeof value === "string" && (feedbackChannels as readonly string[]).includes(value);
}

export function isFeedbackOutputKind(value: unknown): value is FeedbackOutputKind {
  return typeof value === "string" && (feedbackOutputKinds as readonly string[]).includes(value);
}

export function isImplicitFeedbackSignal(value: unknown): value is ImplicitFeedbackSignal {
  return typeof value === "string" && (implicitFeedbackSignals as readonly string[]).includes(value);
}

export function isFeedbackRequestTargetKind(value: unknown): value is FeedbackRequestTargetKind {
  return typeof value === "string" && (feedbackRequestTargetKinds as readonly string[]).includes(value);
}

export interface FeedbackOutputSnapshot {
  text?: string;
  redacted?: boolean;
  app?: string;
}

export interface FeedbackRecord {
  id: string;
  workspace: string;
  userId: string;
  departmentId?: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  level: FeedbackLevel;
  channel: FeedbackChannel;
  verdict?: FeedbackVerdict;
  implicitSignal?: ImplicitFeedbackSignal;
  signalWeight?: FeedbackSignalWeight;
  reasons: FeedbackReason[];
  note?: string;
  outputSnapshot?: FeedbackOutputSnapshot;
  captureId?: string;
  useId?: string;
  taskId?: string;
  modelId?: string;
  skillId?: string;
  knowledgeSources: string[];
  releaseId?: string;
  processId?: string;
  processStep?: string;
  correlationId?: string;
  requestId?: string;
  evalCandidateState: FeedbackEvalCandidateState;
  evalCaseId?: string;
  expectedGuidance?: string;
  resolvedByReleaseId?: string;
  resolutionNotifiedAt?: number;
  createdAt: number;
}

export interface FeedbackRequest {
  id: string;
  workspace: string;
  status: FeedbackRequestStatus;
  askerLabel: string;
  createdBy: string;
  targetKind: FeedbackRequestTargetKind;
  targetId: string;
  targetLabel: string;
  targetDepartments: string[];
  targetGroups: string[];
  startsAt: number;
  endsAt: number;
  maxPerPerson: number;
  questionText?: string;
  stoppedAt?: number;
  stoppedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FeedbackRequestPrompt {
  id: string;
  workspace: string;
  requestId: string;
  userId: string;
  outputId: string;
  status: FeedbackPromptStatus;
  promptedAt: number;
  resolvedAt?: number;
}

export interface FeedbackPromptOffer {
  requestId: string;
  askerLabel: string;
  targetKind: FeedbackRequestTargetKind;
  targetId: string;
  targetLabel: string;
  endsAt: number;
  question: string;
}

export interface FeedbackReasonCount {
  reason: FeedbackReason;
  count: number;
}

export interface FeedbackStatsBucket {
  key: string;
  label: string;
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  message?: string;
  totalCount: number | null;
  goodCount: number | null;
  badCount: number | null;
  problemCount: number | null;
  badRate: number | null;
  mainReasons: FeedbackReasonCount[];
}

export interface FeedbackStats {
  workspace: string;
  from: number;
  to: number;
  minimumGroupSize: number;
  overall: FeedbackStatsBucket;
  byTask: FeedbackStatsBucket[];
  byRelease: FeedbackStatsBucket[];
  bySkill: FeedbackStatsBucket[];
  byDepartment: FeedbackStatsBucket[];
  byFeedbackRequest: FeedbackStatsBucket[];
}

/**
 * Privacy-safe evaluation candidate case derived from a `bad` rating with a written note (X.4).
 * Intentionally omits `userId` so evaluators and administrators never see who reported it (X.6 / ADR 0077).
 */
export interface FeedbackEvalCandidate {
  feedbackId: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  useId?: string;
  taskId?: string;
  modelId?: string;
  skillId?: string;
  releaseId?: string;
  processId?: string;
  processStep?: string;
  reasons: FeedbackReason[];
  note: string;
  /** Present ONLY when BP54 content capture was enabled for this output. */
  outputSnapshot?: FeedbackOutputSnapshot;
  evalCandidateState: FeedbackEvalCandidateState;
  evalCaseId?: string;
  createdAt: number;
}

export interface FeedbackUserPreferences {
  workspace: string;
  userId: string;
  requestsEnabled: boolean;
  updatedAt: number;
}

export interface RegisteredAiOutput {
  workspace: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  app?: string;
  useId?: string;
  taskId?: string;
  modelId?: string;
  skillId?: string;
  knowledgeSources: string[];
  releaseId?: string;
  processId?: string;
  processStep?: string;
  correlationId?: string;
  recipientUserId?: string;
  outputTextRedacted?: string;
  createdAt: number;
}

export interface ChatPlatformOutputLink {
  workspace: string;
  installationId: string;
  conversation: string;
  platformMessageId: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  runId?: string;
  createdAt: number;
}

/* ---- Reusable JSON Schemas ---- */

export const feedbackVerdictSchema: JsonSchema = {
  type: "string",
  enum: [...feedbackVerdicts],
  description: "Explicit feedback verdict: good, bad, or problem.",
};

export const feedbackReasonSchema: JsonSchema = {
  type: "string",
  enum: [...feedbackReasons],
  description: "Optional structured reason for bad or problem feedback.",
};

export const feedbackChannelSchema: JsonSchema = {
  type: "string",
  enum: [...feedbackChannels],
  description: "Channel through which feedback was submitted.",
};

export const feedbackOutputKindSchema: JsonSchema = {
  type: "string",
  enum: [...feedbackOutputKinds],
  description: "Kind of AI output being rated or signaled.",
};

export const implicitFeedbackSignalSchema: JsonSchema = {
  type: "string",
  enum: [...implicitFeedbackSignals],
  description: "Extended implicit feedback signal observed from natural work (X.2).",
};

export const feedbackRequestTargetKindSchema: JsonSchema = {
  type: "string",
  enum: [...feedbackRequestTargetKinds],
  description: "Target scope kind for a Level 3 feedback request.",
};

export const feedbackRecordSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "outputId", "outputKind", "level", "channel", "reasons", "knowledgeSources", "evalCandidateState", "createdAt"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    userId: { type: "string" },
    departmentId: { type: "string" },
    outputId: { type: "string" },
    outputKind: feedbackOutputKindSchema,
    level: { type: "integer", enum: [...feedbackLevels] },
    channel: feedbackChannelSchema,
    verdict: feedbackVerdictSchema,
    implicitSignal: implicitFeedbackSignalSchema,
    signalWeight: { type: "string", enum: [...feedbackSignalWeights] },
    reasons: { type: "array", items: feedbackReasonSchema },
    note: { type: "string" },
    outputSnapshot: {
      type: "object",
      properties: {
        text: { type: "string" },
        redacted: { type: "boolean" },
        app: { type: "string" },
      },
    },
    captureId: { type: "string" },
    useId: { type: "string" },
    taskId: { type: "string" },
    modelId: { type: "string" },
    skillId: { type: "string" },
    knowledgeSources: { type: "array", items: { type: "string" } },
    releaseId: { type: "string" },
    processId: { type: "string" },
    processStep: { type: "string" },
    correlationId: { type: "string" },
    requestId: { type: "string" },
    evalCandidateState: { type: "string", enum: [...feedbackEvalCandidateStates] },
    evalCaseId: { type: "string" },
    expectedGuidance: { type: "string" },
    resolvedByReleaseId: { type: "string" },
    resolutionNotifiedAt: { type: "number" },
    createdAt: { type: "number" },
  },
};

export const feedbackRequestSchema: JsonSchema = {
  type: "object",
  required: [
    "id", "workspace", "status", "askerLabel", "createdBy", "targetKind", "targetId", "targetLabel",
    "targetDepartments", "targetGroups", "startsAt", "endsAt", "maxPerPerson", "createdAt", "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    status: { type: "string", enum: [...feedbackRequestStatuses] },
    askerLabel: { type: "string" },
    createdBy: { type: "string" },
    targetKind: feedbackRequestTargetKindSchema,
    targetId: { type: "string" },
    targetLabel: { type: "string" },
    targetDepartments: { type: "array", items: { type: "string" } },
    targetGroups: { type: "array", items: { type: "string" } },
    startsAt: { type: "number" },
    endsAt: { type: "number" },
    maxPerPerson: { type: "integer", minimum: 1 },
    questionText: { type: "string" },
    stoppedAt: { type: "number" },
    stoppedBy: { type: "string" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
};

export const feedbackStatsBucketSchema: JsonSchema = {
  type: "object",
  required: ["key", "label", "suppressed", "headcount", "minimumGroupSize", "totalCount", "goodCount", "badCount", "problemCount", "badRate", "mainReasons"],
  properties: {
    key: { type: "string" },
    label: { type: "string" },
    suppressed: { type: "boolean" },
    headcount: { type: "integer", minimum: 0 },
    minimumGroupSize: { type: "integer", minimum: 5 },
    message: { type: "string" },
    totalCount: { type: ["integer", "null"] },
    goodCount: { type: ["integer", "null"] },
    badCount: { type: ["integer", "null"] },
    problemCount: { type: ["integer", "null"] },
    badRate: { type: ["number", "null"] },
    mainReasons: {
      type: "array",
      items: {
        type: "object",
        required: ["reason", "count"],
        properties: {
          reason: feedbackReasonSchema,
          count: { type: "integer", minimum: 0 },
        },
      },
    },
  },
};

export const feedbackEvalCandidateSchema: JsonSchema = {
  type: "object",
  required: ["feedbackId", "outputId", "outputKind", "reasons", "note", "evalCandidateState", "createdAt"],
  properties: {
    feedbackId: { type: "string" },
    outputId: { type: "string" },
    outputKind: feedbackOutputKindSchema,
    useId: { type: "string" },
    taskId: { type: "string" },
    modelId: { type: "string" },
    skillId: { type: "string" },
    releaseId: { type: "string" },
    processId: { type: "string" },
    processStep: { type: "string" },
    reasons: { type: "array", items: feedbackReasonSchema },
    note: { type: "string" },
    outputSnapshot: {
      type: "object",
      properties: {
        text: { type: "string" },
        redacted: { type: "boolean" },
        app: { type: "string" },
      },
    },
    evalCandidateState: { type: "string", enum: [...feedbackEvalCandidateStates] },
    evalCaseId: { type: "string" },
    createdAt: { type: "number" },
  },
};

/* ---- Declared Workspace Events ---- */

export const aiFeedbackEvents: readonly EventDefinition[] = [
  {
    type: "copilot.feedback.submitted",
    version: 1,
    resource: FEEDBACK_RESOURCE,
    description: "Explicit feedback (Good, Bad, or Problem) was submitted on an AI output across the page, MCP, CLI, Flows, external chat platforms, or AG-UI. Carries only aggregate-safe identifiers and structured reasons, never uncaptured content.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["feedbackId", "outputId", "outputKind", "verdict", "level", "channel", "reasons"],
      properties: {
        feedbackId: { type: "string", description: "Unique feedback record identifier." },
        outputId: { type: "string", description: "Identifier of the rated AI output." },
        outputKind: feedbackOutputKindSchema,
        verdict: feedbackVerdictSchema,
        level: { type: "integer", enum: [...feedbackLevels], description: "Feedback taxonomy level (0-3)." },
        channel: feedbackChannelSchema,
        reasons: { type: "array", items: feedbackReasonSchema, description: "Optional structured reasons supplied with bad or problem verdicts." },
        useId: { type: "string", description: "Resolved model use identifier, if recorded." },
        taskId: { type: "string", description: "Resolved AI task identifier, if recorded." },
        skillId: { type: "string", description: "Resolved skill identifier, if recorded." },
        releaseId: { type: "string", description: "Resolved AI release identifier, if recorded." },
        requestId: { type: "string", description: "Level 3 feedback request identifier when answered from a prompt." },
      },
    },
  },
  {
    type: "copilot.feedbackRequest.started",
    version: 1,
    resource: FEEDBACK_REQUEST_RESOURCE,
    description: "An administrator started a scoped, time-boxed Level 3 feedback request for a feature, task, skill, or release rollout.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["requestId", "askerLabel", "targetKind", "targetId", "targetLabel", "startsAt", "endsAt", "maxPerPerson"],
      properties: {
        requestId: { type: "string", description: "Unique feedback request identifier." },
        askerLabel: { type: "string", description: "Display label of who is asking for feedback (for example IT or Operations)." },
        targetKind: feedbackRequestTargetKindSchema,
        targetId: { type: "string", description: "Identifier of the targeted feature, task, skill, or release rollout." },
        targetLabel: { type: "string", description: "Human-readable name of the targeted AI capability or rollout." },
        startsAt: { type: "number", description: "Unix ms when the request begins." },
        endsAt: { type: "number", description: "Unix ms when the request automatically ends." },
        maxPerPerson: { type: "integer", minimum: 1, description: "Maximum prompts shown per person for this request." },
      },
    },
  },
  {
    type: "copilot.feedbackRequest.ended",
    version: 1,
    resource: FEEDBACK_REQUEST_RESOURCE,
    description: "A targeted Level 3 feedback request stopped early by administrator action or automatically reached its end time.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["requestId", "targetKind", "targetId", "reason", "endedAt"],
      properties: {
        requestId: { type: "string", description: "Unique feedback request identifier." },
        targetKind: feedbackRequestTargetKindSchema,
        targetId: { type: "string", description: "Identifier of the targeted feature, task, skill, or release rollout." },
        reason: { type: "string", enum: ["stopped", "expired"], description: "Whether the request was manually stopped or reached endsAt." },
        endedAt: { type: "number", description: "Unix ms when the request ended." },
      },
    },
  },
];
