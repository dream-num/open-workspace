import type {
  ChatPlatformOutputLink,
  FeedbackChannel,
  FeedbackEvalCandidateState,
  FeedbackLevel,
  FeedbackOutputKind,
  FeedbackOutputSnapshot,
  FeedbackPromptStatus,
  FeedbackReason,
  FeedbackRecord,
  FeedbackRequest,
  FeedbackRequestPrompt,
  FeedbackRequestStatus,
  FeedbackRequestTargetKind,
  FeedbackSignalWeight,
  FeedbackUserPreferences,
  FeedbackVerdict,
  ImplicitFeedbackSignal,
  RegisteredAiOutput,
} from "@open-workspace/core/ai-feedback";
import type { Migration } from "./migration.ts";

/*
 * BP69: Supplementary Requirement X — Feedback on Every AI Output.
 * Strictly additive paired SQLite & PostgreSQL migrations 690-693 ONLY.
 * Every table carries `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`.
 */

const migration690 = (big: string) => `
  CREATE TABLE ai_feedback (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    department_id TEXT,
    output_id TEXT NOT NULL,
    output_kind TEXT NOT NULL,
    level INTEGER NOT NULL,
    channel TEXT NOT NULL,
    verdict TEXT,
    implicit_signal TEXT,
    signal_weight TEXT,
    reasons_json TEXT NOT NULL,
    note TEXT,
    output_snapshot_json TEXT,
    capture_id TEXT,
    use_id TEXT,
    task_id TEXT,
    model_id TEXT,
    skill_id TEXT,
    knowledge_sources_json TEXT NOT NULL,
    release_id TEXT,
    process_id TEXT,
    process_step TEXT,
    correlation_id TEXT,
    request_id TEXT,
    eval_candidate_state TEXT NOT NULL DEFAULT 'none',
    eval_case_id TEXT,
    expected_guidance TEXT,
    resolved_by_release_id TEXT,
    resolution_notified_at ${big},
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX ai_feedback_created ON ai_feedback (workspace_id, created_at);
  CREATE INDEX ai_feedback_user ON ai_feedback (workspace_id, user_id);
  CREATE INDEX ai_feedback_output ON ai_feedback (workspace_id, output_id);
  CREATE INDEX ai_feedback_skill ON ai_feedback (workspace_id, skill_id);
  CREATE INDEX ai_feedback_release ON ai_feedback (workspace_id, release_id);
  CREATE INDEX ai_feedback_task ON ai_feedback (workspace_id, task_id);
`;

const migration691 = (big: string) => `
  CREATE TABLE ai_feedback_requests (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    asker_label TEXT NOT NULL,
    created_by TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_label TEXT NOT NULL,
    target_departments_json TEXT NOT NULL,
    target_groups_json TEXT NOT NULL,
    starts_at ${big} NOT NULL,
    ends_at ${big} NOT NULL,
    max_per_person INTEGER NOT NULL,
    question_text TEXT,
    stopped_at ${big},
    stopped_by TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX ai_feedback_requests_status ON ai_feedback_requests (workspace_id, status, ends_at);
`;

const migration692 = (big: string) => `
  CREATE TABLE ai_feedback_request_prompts (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    output_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('shown', 'answered', 'dismissed')),
    prompted_at ${big} NOT NULL,
    resolved_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX ai_feedback_request_prompts_user ON ai_feedback_request_prompts (workspace_id, user_id, prompted_at DESC);
  CREATE INDEX ai_feedback_request_prompts_request ON ai_feedback_request_prompts (workspace_id, request_id, user_id);
  CREATE INDEX ai_feedback_request_prompts_output ON ai_feedback_request_prompts (workspace_id, user_id, output_id);

  CREATE TABLE ai_feedback_user_prefs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    requests_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
`;

const migration693 = (big: string) => `
  CREATE TABLE ai_output_registry (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    output_id TEXT NOT NULL,
    output_kind TEXT NOT NULL,
    app TEXT,
    use_id TEXT,
    task_id TEXT,
    model_id TEXT,
    skill_id TEXT,
    knowledge_sources_json TEXT NOT NULL,
    release_id TEXT,
    process_id TEXT,
    process_step TEXT,
    correlation_id TEXT,
    recipient_user_id TEXT,
    output_text_redacted TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, output_id)
  );
  CREATE INDEX ai_output_registry_created ON ai_output_registry (workspace_id, created_at DESC);

  CREATE TABLE chat_platform_output_links (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    installation_id TEXT NOT NULL,
    conversation TEXT NOT NULL,
    platform_message_id TEXT NOT NULL,
    output_id TEXT NOT NULL,
    output_kind TEXT NOT NULL,
    run_id TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, installation_id, conversation, platform_message_id)
  );
  CREATE INDEX chat_platform_output_links_output ON chat_platform_output_links (workspace_id, output_id);
`;

export const aiFeedbackMigrations: readonly Migration[] = [
  {
    id: 690,
    name: "AI output feedback records (explicit verdicts, extended implicit signals, evaluation candidates, resolution tracking)",
    sqlite: migration690("INTEGER"),
    postgres: migration690("BIGINT"),
  },
  {
    id: 691,
    name: "targeted time-boxed Level 3 AI feedback requests",
    sqlite: migration691("INTEGER"),
    postgres: migration691("BIGINT"),
  },
  {
    id: 692,
    name: "Level 3 feedback request prompt tracking and per-user opt-out preferences",
    sqlite: migration692("INTEGER"),
    postgres: migration692("BIGINT"),
  },
  {
    id: 693,
    name: "AI output metadata registry and external chat platform output links",
    sqlite: migration693("INTEGER"),
    postgres: migration693("BIGINT"),
  },
];

export const aiFeedbackTables = [
  "ai_feedback",
  "ai_feedback_requests",
  "ai_feedback_request_prompts",
  "ai_feedback_user_prefs",
  "ai_output_registry",
  "chat_platform_output_links",
] as const;

/* ---- Row Types & Mappers ---- */

export interface AiFeedbackRow {
  id: string;
  workspace_id: string;
  user_id: string;
  department_id: string | null;
  output_id: string;
  output_kind: string;
  level: number;
  channel: string;
  verdict: string | null;
  implicit_signal: string | null;
  signal_weight: string | null;
  reasons_json: string;
  note: string | null;
  output_snapshot_json: string | null;
  capture_id: string | null;
  use_id: string | null;
  task_id: string | null;
  model_id: string | null;
  skill_id: string | null;
  knowledge_sources_json: string;
  release_id: string | null;
  process_id: string | null;
  process_step: string | null;
  correlation_id: string | null;
  request_id: string | null;
  eval_candidate_state: string;
  eval_case_id: string | null;
  expected_guidance: string | null;
  resolved_by_release_id: string | null;
  resolution_notified_at: number | string | null;
  created_at: number | string;
}

export interface AiFeedbackRequestRow {
  id: string;
  workspace_id: string;
  status: string;
  asker_label: string;
  created_by: string;
  target_kind: string;
  target_id: string;
  target_label: string;
  target_departments_json: string;
  target_groups_json: string;
  starts_at: number | string;
  ends_at: number | string;
  max_per_person: number;
  question_text: string | null;
  stopped_at: number | string | null;
  stopped_by: string | null;
  created_at: number | string;
  updated_at: number | string;
}

export interface AiFeedbackRequestPromptRow {
  id: string;
  workspace_id: string;
  request_id: string;
  user_id: string;
  output_id: string;
  status: string;
  prompted_at: number | string;
  resolved_at: number | string | null;
}

export interface AiFeedbackUserPrefsRow {
  workspace_id: string;
  user_id: string;
  requests_enabled: number;
  updated_at: number | string;
}

export interface AiOutputRegistryRow {
  workspace_id: string;
  output_id: string;
  output_kind: string;
  app: string | null;
  use_id: string | null;
  task_id: string | null;
  model_id: string | null;
  skill_id: string | null;
  knowledge_sources_json: string;
  release_id: string | null;
  process_id: string | null;
  process_step: string | null;
  correlation_id: string | null;
  recipient_user_id: string | null;
  output_text_redacted: string | null;
  created_at: number | string;
}

export interface ChatPlatformOutputLinkRow {
  workspace_id: string;
  installation_id: string;
  conversation: string;
  platform_message_id: string;
  output_id: string;
  output_kind: string;
  run_id: string | null;
  created_at: number | string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function aiFeedbackFromRow(row: AiFeedbackRow): FeedbackRecord {
  const snapshot = row.output_snapshot_json
    ? parseJson<FeedbackOutputSnapshot | undefined>(row.output_snapshot_json, undefined)
    : undefined;
  return {
    id: row.id,
    workspace: row.workspace_id,
    userId: row.user_id,
    ...(row.department_id ? { departmentId: row.department_id } : {}),
    outputId: row.output_id,
    outputKind: row.output_kind as FeedbackOutputKind,
    level: Number(row.level) as FeedbackLevel,
    channel: row.channel as FeedbackChannel,
    ...(row.verdict ? { verdict: row.verdict as FeedbackVerdict } : {}),
    ...(row.implicit_signal ? { implicitSignal: row.implicit_signal as ImplicitFeedbackSignal } : {}),
    ...(row.signal_weight ? { signalWeight: row.signal_weight as FeedbackSignalWeight } : {}),
    reasons: parseJson<FeedbackReason[]>(row.reasons_json, []),
    ...(row.note !== null ? { note: row.note } : {}),
    ...(snapshot ? { outputSnapshot: snapshot } : {}),
    ...(row.capture_id ? { captureId: row.capture_id } : {}),
    ...(row.use_id ? { useId: row.use_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.skill_id ? { skillId: row.skill_id } : {}),
    knowledgeSources: parseJson<string[]>(row.knowledge_sources_json, []),
    ...(row.release_id ? { releaseId: row.release_id } : {}),
    ...(row.process_id ? { processId: row.process_id } : {}),
    ...(row.process_step ? { processStep: row.process_step } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    ...(row.request_id ? { requestId: row.request_id } : {}),
    evalCandidateState: (row.eval_candidate_state || "none") as FeedbackEvalCandidateState,
    ...(row.eval_case_id ? { evalCaseId: row.eval_case_id } : {}),
    ...(row.expected_guidance !== null ? { expectedGuidance: row.expected_guidance } : {}),
    ...(row.resolved_by_release_id ? { resolvedByReleaseId: row.resolved_by_release_id } : {}),
    ...(row.resolution_notified_at !== null ? { resolutionNotifiedAt: Number(row.resolution_notified_at) } : {}),
    createdAt: Number(row.created_at),
  };
}

export function aiFeedbackValues(record: FeedbackRecord): unknown[] {
  return [
    record.id,
    record.workspace,
    record.userId,
    record.departmentId ?? null,
    record.outputId,
    record.outputKind,
    record.level,
    record.channel,
    record.verdict ?? null,
    record.implicitSignal ?? null,
    record.signalWeight ?? null,
    JSON.stringify(record.reasons ?? []),
    record.note ?? null,
    record.outputSnapshot ? JSON.stringify(record.outputSnapshot) : null,
    record.captureId ?? null,
    record.useId ?? null,
    record.taskId ?? null,
    record.modelId ?? null,
    record.skillId ?? null,
    JSON.stringify(record.knowledgeSources ?? []),
    record.releaseId ?? null,
    record.processId ?? null,
    record.processStep ?? null,
    record.correlationId ?? null,
    record.requestId ?? null,
    record.evalCandidateState ?? "none",
    record.evalCaseId ?? null,
    record.expectedGuidance ?? null,
    record.resolvedByReleaseId ?? null,
    record.resolutionNotifiedAt ?? null,
    record.createdAt,
  ];
}

export function aiFeedbackRequestFromRow(row: AiFeedbackRequestRow): FeedbackRequest {
  return {
    id: row.id,
    workspace: row.workspace_id,
    status: row.status as FeedbackRequestStatus,
    askerLabel: row.asker_label,
    createdBy: row.created_by,
    targetKind: row.target_kind as FeedbackRequestTargetKind,
    targetId: row.target_id,
    targetLabel: row.target_label,
    targetDepartments: parseJson<string[]>(row.target_departments_json, []),
    targetGroups: parseJson<string[]>(row.target_groups_json, []),
    startsAt: Number(row.starts_at),
    endsAt: Number(row.ends_at),
    maxPerPerson: Number(row.max_per_person),
    ...(row.question_text !== null ? { questionText: row.question_text } : {}),
    ...(row.stopped_at !== null ? { stoppedAt: Number(row.stopped_at) } : {}),
    ...(row.stopped_by ? { stoppedBy: row.stopped_by } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function aiFeedbackRequestValues(req: FeedbackRequest): unknown[] {
  return [
    req.id,
    req.workspace,
    req.status,
    req.askerLabel,
    req.createdBy,
    req.targetKind,
    req.targetId,
    req.targetLabel,
    JSON.stringify(req.targetDepartments ?? []),
    JSON.stringify(req.targetGroups ?? []),
    req.startsAt,
    req.endsAt,
    req.maxPerPerson,
    req.questionText ?? null,
    req.stoppedAt ?? null,
    req.stoppedBy ?? null,
    req.createdAt,
    req.updatedAt,
  ];
}

export function aiFeedbackPromptFromRow(row: AiFeedbackRequestPromptRow): FeedbackRequestPrompt {
  return {
    id: row.id,
    workspace: row.workspace_id,
    requestId: row.request_id,
    userId: row.user_id,
    outputId: row.output_id,
    status: row.status as FeedbackPromptStatus,
    promptedAt: Number(row.prompted_at),
    ...(row.resolved_at !== null ? { resolvedAt: Number(row.resolved_at) } : {}),
  };
}

export function aiFeedbackPromptValues(prompt: FeedbackRequestPrompt): unknown[] {
  return [
    prompt.id,
    prompt.workspace,
    prompt.requestId,
    prompt.userId,
    prompt.outputId,
    prompt.status,
    prompt.promptedAt,
    prompt.resolvedAt ?? null,
  ];
}

export function aiFeedbackUserPrefsFromRow(row: AiFeedbackUserPrefsRow): FeedbackUserPreferences {
  return {
    workspace: row.workspace_id,
    userId: row.user_id,
    requestsEnabled: Boolean(row.requests_enabled),
    updatedAt: Number(row.updated_at),
  };
}

export function aiFeedbackUserPrefsValues(prefs: FeedbackUserPreferences): unknown[] {
  return [prefs.workspace, prefs.userId, prefs.requestsEnabled ? 1 : 0, prefs.updatedAt];
}

export function aiOutputRegistryFromRow(row: AiOutputRegistryRow): RegisteredAiOutput {
  return {
    workspace: row.workspace_id,
    outputId: row.output_id,
    outputKind: row.output_kind as FeedbackOutputKind,
    ...(row.app ? { app: row.app } : {}),
    ...(row.use_id ? { useId: row.use_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.skill_id ? { skillId: row.skill_id } : {}),
    knowledgeSources: parseJson<string[]>(row.knowledge_sources_json, []),
    ...(row.release_id ? { releaseId: row.release_id } : {}),
    ...(row.process_id ? { processId: row.process_id } : {}),
    ...(row.process_step ? { processStep: row.process_step } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    ...(row.recipient_user_id ? { recipientUserId: row.recipient_user_id } : {}),
    ...(row.output_text_redacted !== null ? { outputTextRedacted: row.output_text_redacted } : {}),
    createdAt: Number(row.created_at),
  };
}

export function aiOutputRegistryValues(output: RegisteredAiOutput): unknown[] {
  return [
    output.workspace,
    output.outputId,
    output.outputKind,
    output.app ?? null,
    output.useId ?? null,
    output.taskId ?? null,
    output.modelId ?? null,
    output.skillId ?? null,
    JSON.stringify(output.knowledgeSources ?? []),
    output.releaseId ?? null,
    output.processId ?? null,
    output.processStep ?? null,
    output.correlationId ?? null,
    output.recipientUserId ?? null,
    output.outputTextRedacted ?? null,
    output.createdAt,
  ];
}

export function chatPlatformOutputLinkFromRow(row: ChatPlatformOutputLinkRow): ChatPlatformOutputLink {
  return {
    workspace: row.workspace_id,
    installationId: row.installation_id,
    conversation: row.conversation,
    platformMessageId: row.platform_message_id,
    outputId: row.output_id,
    outputKind: row.output_kind as FeedbackOutputKind,
    ...(row.run_id ? { runId: row.run_id } : {}),
    createdAt: Number(row.created_at),
  };
}

export function chatPlatformOutputLinkValues(link: ChatPlatformOutputLink): unknown[] {
  return [
    link.workspace,
    link.installationId,
    link.conversation,
    link.platformMessageId,
    link.outputId,
    link.outputKind,
    link.runId ?? null,
    link.createdAt,
  ];
}
