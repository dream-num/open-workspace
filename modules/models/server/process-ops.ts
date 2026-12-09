import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { check as checkConfigValue, type ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { DEFAULT_DEIDENTIFICATION_RULES, type LearningAudience, type LearningSensitivityTag } from "@open-workspace/core/learning";
import { skillProblem } from "@open-workspace/core/skills";
import {
  AI_RELEASE_STATUSES,
  DEFAULT_REPLAY_TOLERANCE,
  PROCESS_OUTCOMES,
  PROCESS_SOURCE_KINDS,
  RELEASE_ROLLOUT_MODES,
  RELEASE_ROLLOUT_STATUSES,
  computeAbMinSampleSizePerArm,
  diffReleaseConfigs,
  evaluateAbExperiment,
  type AiReleaseConfigSnapshot,
  type AiReleaseRecord,
  type AiReleaseStatus,
  type ModelCallTraceRecord,
  type ModelRefContract,
  type ModelTaskCard,
  type ProcessCatalogEntry,
  type ProcessInstanceRecord,
  type ProcessOutcome,
  type ProcessOutcomeMetrics,
  type ProcessSlo,
  type ProcessSourceKind,
  type ProcessStepDefinition,
  type ReleaseAbConfig,
  type ReleaseReplayRecord,
  type ReleaseReplayScores,
  type ReleaseRolloutMode,
  type ReleaseRolloutRecord,
  type ReplayFailingCase,
  type ReplayProcessScores,
  type ReplayTolerance,
  type RolloutGuardrails,
  type TaskBindingConstraints,
} from "@open-workspace/core/process-ops";
import { SIMULATED_COMPANY, type SimulatedReplayCase } from "@open-workspace/core/simulated-company";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { feedbackReasons, type FeedbackReason } from "@open-workspace/core/ai-feedback";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { StageMetricsPort } from "@open-workspace/server-core/outcomes-stages";
import type { EmergencyStopPort } from "@open-workspace/server-core/aiops";
import { recordedFirst, Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { BitemporalKnowledgePort } from "@open-workspace/server-core/knowledge";
import type { LearningCapturePort, LearningGovernancePort, OntologyInfoPort } from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  NO_MODEL_CONFIGURED_REASON,
  modelKinds,
  type GenerateInput,
  type GenerateResult,
  type ModelKind,
  type ModelNeed,
  type ModelRolesPort,
  type ReleaseModelOverride,
  type ReleaseModelResolver,
  type ResolvedModelBinding,
} from "@open-workspace/server-core/models";
import type { AttentionMetricsPort, Notifications } from "@open-workspace/server-core/notifications";
import {
  applyComplementarySuppression,
  getMinimumGroupSize,
  smallGroupMessage,
  suppressSmallGroup,
  type MinimumGroupSizeService,
} from "@open-workspace/server-core/privacy";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { OrganizationSkillSnapshot, Skills as SkillsPort } from "@open-workspace/server-core/skills";
import { hasConfiguredModel, type DeclaredUse } from "./calls.ts";
import { serves } from "./catalog.ts";
import { deidentifyText, type DeidentificationContext } from "./learning-deidentify.ts";
import { departmentAncestorChain, departmentSubtreeIds, resolveLayeredCapturePolicy } from "./learning-policy.ts";
import type { LearningRepository } from "./learning-repository.ts";
import { monthStart, policyKeys, refKey } from "./policy.ts";
import type { ProcessOpsRepository } from "./process-ops-repository.ts";
import type { ModelMeter, ModelsRepository } from "./repository.ts";

/*
 * BP59 Part M — Process Operations (LLMOps judged by processes):
 * - M.2 Process catalog, 6 outcome measures (with Part S.1 minimum group size + complementary suppression), SLOs & Process Map.
 * - M.3 AI configuration releases: whole-org snapshot, structural diff, 1-step rollback.
 * - M.4 Isolated sandbox replay: de-identified captured cases (content capture ON only) + M.9 simulated company,
 *       hard side-effect stubbing (zero real mails/approvals/writes), budget preview, regression gate with failing case diffs.
 * - M.5 Department rollout with automatic process & attention guardrails (1-step rollback + P0 alert to initiating admin),
 *       privilege-gated promotion (`models.release.promote`), and advanced deterministic A/B with power sample-size guard.
 * - M.6 Automatic private call tracing: tagged by use/task/process/step/release, NO userId column/filter (L.6),
 *       `models.trace.read` privilege + recordedFirst audit, ontology-type redaction, configurable retention.
 * - M.7 Task cards & 4-level binding precedence (flow step -> task override -> use override -> Part R role),
 *       constraints (privateOnly/costCeiling/latencyCeiling), and specialist confidence fallback capture (L.3).
 * - M.8 Provider failure rules-only degradation notification (deduplicated once per user/window).
 */

export const TRACE_RETENTION_KEY = "models.traces.retentionDays";
export const DEFAULT_TRACE_RETENTION_DAYS = 30;

export const processOpsSettings: ServerConfigDefinition[] = [
  {
    key: TRACE_RETENTION_KEY,
    version: 1,
    label: "Model call trace retention (days)",
    description: "How many days automatic redacted model call traces are kept for process diagnosis and specialist task evaluation.",
    type: "integer",
    default: DEFAULT_TRACE_RETENTION_DAYS,
    minimum: 1,
    maximum: 365,
    scopes: ["organization"],
    effect: "live",
  },
];

const adminBase = {
  version: 1,
  module: "models",
  execution: "inline",
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  openWorld: false,
  administrative: true,
} as const;

const look = { ...adminBase, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const write = { ...adminBase, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;
const writeIdemp = { ...adminBase, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

const refSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["connection", "model"],
  properties: {
    connection: { type: "string", minLength: 1 },
    model: { type: "string", minLength: 1 },
  },
};

const forbidden = (msg: string) => new WorkspaceError("forbidden", msg);
const invalid = (msg: string) => new WorkspaceError("invalid_input", msg);
const notFound = (msg: string) => new WorkspaceError("not_found", msg);
const precondition = (msg: string) => new WorkspaceError("precondition_failed", msg);
const conflict = (msg: string) => new WorkspaceError("conflict", msg);

const RESTRICTED_LABEL_RE = /\b(?:confidential|secret|restricted|highly[-_\s]?confidential|classified|pii|phi)\b|\u673a\u5bc6|\u7edd\u5bc6|\u4fdd\u5bc6|\u53d7\u9650/iu;

function isRestrictedLabel(tag: LearningSensitivityTag): boolean {
  if (tag.restricted) return true;
  if (tag.name && RESTRICTED_LABEL_RE.test(tag.name)) return true;
  if (RESTRICTED_LABEL_RE.test(tag.labelId)) return true;
  return false;
}

function retentionAppForResource(resourceType?: string): string | undefined {
  if (!resourceType) return undefined;
  if (resourceType === "drive.file" || resourceType === "file" || resourceType.startsWith("drive.")) return "drive";
  if (resourceType.startsWith("chat.")) return "chat";
  if (resourceType.startsWith("mail.")) return "mail";
  if (resourceType.startsWith("calendar.")) return "calendar";
  if (resourceType.startsWith("meet.")) return "meet";
  if (resourceType.startsWith("office.")) return "drive";
  return undefined;
}

const VALID_MODEL_KINDS = new Set<string>(modelKinds);
const TRACE_PURGE_INTERVAL_MS = 10 * 60_000;

export const SIDE_EFFECT_CAPABILITIES = new Set([
  "mail.message.send",
  "mail.draft.send",
  "approvals.request.decide",
  "approvals.request.approve",
  "approvals.request.reject",
  "drive.file.update",
  "drive.file.delete",
  "office.document.write",
  "chat.message.post",
  "chat.message.send",
  "automation.webhook.send",
  "automation.connection.call",
  "calendar.event.create",
  "notifications.notice.send",
]);

/** Frozen read-only snapshot of a replay case so sandbox reads never touch live workspace state (Part M.4). */
export interface SandboxCaseSnapshot {
  caseId: string;
  processSlug: string;
  taskKey: string;
  prompt: string;
  departmentId?: string;
  expectedSummary?: string;
  /** Bitemporal record-time coordinate (`knownAt`) pinned to the replay case's timestamp (BP68 U.8). */
  knownAt?: number;
  bitemporalKnowledge?: { passagesCount: number; factsCount: number; conflictsCount: number };
}

/** Hard sandbox side-effect interceptor: records attempted side effects without executing any external/lasting act. */
export class SandboxSideEffectRecorder {
  readonly intercepted: { caseId: string; capability: string; payload: unknown }[] = [];

  recordAttempt(caseId: string, capability: string, payload: unknown): { stubbed: true; executed: false; capability: string } {
    this.intercepted.push({ caseId, capability, payload });
    return { stubbed: true, executed: false, capability };
  }

  get count(): number {
    return this.intercepted.length;
  }
}

/**
 * Sandboxed capability dispatcher enforced during Part M.4 release replays:
 * - Intercepts EVERY capability in `SIDE_EFFECT_CAPABILITIES`, every registered capability whose `effect !== "none"`,
 *   and any unknown/unrecognized capability (fail-closed) through `SandboxSideEffectRecorder` (zero real side effects).
 * - Answers known read-only (`effect === "none"`) capabilities strictly from the frozen `SandboxCaseSnapshot` (never live DB/Mail/Drive).
 * - Restricts network access strictly to the release's declared model connection IDs.
 */
export class SandboxCapabilityDispatcher {
  readonly recorder: SandboxSideEffectRecorder;
  readonly allowedConnections: ReadonlySet<string>;
  readonly readsServed: { caseId: string; capability: string; knownAt?: number }[] = [];
  private readonly registry: CapabilityRegistry | undefined;

  constructor(options: {
    recorder: SandboxSideEffectRecorder;
    allowedConnections: Iterable<string>;
    registry?: CapabilityRegistry;
  }) {
    this.recorder = options.recorder;
    this.allowedConnections = new Set(options.allowedConnections);
    this.registry = options.registry;
  }

  /** Normalizes a model tool name (e.g. `mail_message_send`) to its capability ID (`mail.message.send`). */
  normalizeCapability(rawName: string): string {
    const trimmed = rawName.trim();
    if (SIDE_EFFECT_CAPABILITIES.has(trimmed)) return trimmed;
    const dotted = trimmed.replaceAll("_", ".");
    if (SIDE_EFFECT_CAPABILITIES.has(dotted)) return dotted;
    const defs = this.registry?.definitions() ?? [];
    const exact = defs.find((d) => d.id === trimmed || d.id === dotted || d.id.replaceAll(".", "_") === trimmed);
    return exact?.id ?? dotted;
  }

  /** Returns true when the capability has a lasting/outside side effect or is unrecognized (fail-closed). */
  isSideEffect(rawName: string): boolean {
    const capId = this.normalizeCapability(rawName);
    if (SIDE_EFFECT_CAPABILITIES.has(capId)) return true;
    const def = this.registry?.definitions().find((d) => d.id === capId);
    if (!def) return true; // Fail closed: unknown capability is never executed live.
    return def.effect !== "none";
  }

  /** Asserts that a model connection is explicitly declared on the release being replayed (network restriction). */
  assertModelConnectionAllowed(connectionId: string): void {
    if (!this.allowedConnections.has(connectionId)) {
      throw new WorkspaceError(
        "forbidden",
        `Sandbox replay blocked network access to connection "${connectionId}": only the release's declared model connections are permitted.`,
      );
    }
  }

  /** Dispatches one tool/capability call inside the sandbox: side effects -> recording stub; reads -> frozen case snapshot. */
  dispatch(
    caseId: string,
    rawCapability: string,
    payload: unknown,
    snapshot: SandboxCaseSnapshot,
  ): { stubbed: true; executed: false; capability: string; snapshot?: SandboxCaseSnapshot } {
    const capId = this.normalizeCapability(rawCapability);
    if (this.isSideEffect(capId)) {
      return this.recorder.recordAttempt(caseId, capId, payload);
    }
    this.readsServed.push({ caseId, capability: capId, ...(snapshot.knownAt !== undefined ? { knownAt: snapshot.knownAt } : {}) });
    return {
      stubbed: true,
      executed: false,
      capability: capId,
      snapshot,
    };
  }
}

export interface ProcessOpsOptions {
  repository: ProcessOpsRepository;
  modelsRepository: ModelsRepository;
  learningRepository: LearningRepository;
  rolesPort: ModelRolesPort;
  configuration: ConfigurationService;
  audit: AuditRepository;
  events?: Events;
  notifications?: Notifications;
  adminPrivileges?: AdminPrivilegeService;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  retention?: RetentionPort;
  ontology?: () => OntologyInfoPort | undefined;
  bitemporalKnowledge?: () => BitemporalKnowledgePort | undefined;
  aiFeedback?: () => AiFeedbackPort | undefined;
  governance?: LearningGovernancePort;
  capturePort?: LearningCapturePort;
  attentionMetrics?: () => AttentionMetricsPort | undefined;
  stageMetrics?: () => StageMetricsPort | undefined;
  emergencyStop?: () => EmergencyStopPort | undefined;
  skills?: () => SkillsPort | undefined;
  capabilitiesRegistry?: () => CapabilityRegistry | undefined;
  declaredUses: ReadonlyMap<string, DeclaredUse>;
  evaluateModel?: (ref: ModelRefContract, input: GenerateInput, context: ExecutionContext, evalOptions?: { meter?: ModelMeter }) => Promise<GenerateResult>;
  softwareVersion?: string;
  now?: () => number;
}

export interface CallTraceInput {
  workspace: string;
  useId: string;
  app?: string;
  caller?: ExecutionContext;
  taskId?: string;
  processId?: string;
  stepName?: string;
  correlationId?: string;
  releaseId?: string;
  connectionId: string;
  modelId: string;
  departmentId?: string;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  status: ModelCallTraceRecord["status"];
  fallbackUsed: boolean;
  promptText?: string;
  outputText?: string;
}

export interface ProcessOpsService {
  capabilities: Capability[];
  releaseResolver: ReleaseModelResolver;
  recordCallTrace(input: CallTraceInput): Promise<ModelCallTraceRecord>;
  notifyProviderDegraded(context: ExecutionContext, useId: string, reason: string): Promise<{ notified: boolean; degradedTo: "rules_only" }>;
  resolveTaskBinding(input: {
    workspace: string;
    useId: string;
    taskId?: string;
    departmentId?: string;
    groupIds?: string[];
    flowStepModel?: ModelRefContract;
    context?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>;
    liveCall?: boolean;
  }): Promise<{
    level: "flow_step" | "task_override" | "use_override" | "role";
    primary?: ModelRefContract;
    fallbacks: ModelRefContract[];
    releaseId?: string;
    arm?: string;
    constraintsApplied: string[];
    skippedCandidates: { ref: ModelRefContract; reason: string }[];
  }>;
  /** Live call resolver wiring the full 4-layer stack (flowStep -> task -> use -> role) & constraints into `calls.ts` (Part M.7). */
  resolveBindingForCall(
    workspace: string,
    useId: string,
    caller?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
    hints?: { taskId?: string; flowStepModel?: ModelRefContract },
  ): Promise<ResolvedModelBinding>;
  handleModelFallback(input: {
    context: ExecutionContext;
    useId: string;
    taskId?: string;
    primaryModel: ModelRefContract;
    fallbackModel: ModelRefContract;
    reason: string;
  }): Promise<void>;
  recordSpecialistFallback(input: {
    context: ExecutionContext;
    taskId: string;
    useId: string;
    specialistModel: ModelRefContract;
    fallbackModel: ModelRefContract;
    reason: string;
    audience?: LearningAudience;
    sourceResourceType?: string;
    sourceResourceId?: string;
    sensitivityLabels?: LearningSensitivityTag[];
    promptText?: string;
    specialistOutput?: string;
    fallbackOutput?: string;
  }): Promise<void>;
  /** Periodic Part M.5 scheduler hook evaluating all active rollouts across workspaces (skipped under Emergency Stop). */
  checkAllActiveRollouts(): Promise<{ checked: number; breached: number }>;
}

const sandboxReleaseOverride = new AsyncLocalStorage<ReleaseModelOverride | undefined>();

function deterministicAbArm(rolloutId: string, actorId: string, candidatePercent: number, explicit?: Record<string, "baseline" | "candidate">): "baseline" | "candidate" {
  if (explicit && (explicit[actorId] === "baseline" || explicit[actorId] === "candidate")) {
    return explicit[actorId]!;
  }
  const digest = createHash("sha256").update(`${rolloutId}:${actorId}`).digest();
  const bucket = digest.readUInt32BE(0) % 100;
  return bucket < Math.max(0, Math.min(100, candidatePercent)) ? "candidate" : "baseline";
}

function toRoleOverrideMap(config: AiReleaseConfigSnapshot): ReleaseModelOverride["roles"] {
  const roles: Partial<Record<ModelKind, { model: ModelRefContract; fallback?: ModelRefContract }>> = {};
  for (const kind of modelKinds) {
    const binding = config.roles[kind];
    if (binding?.model) {
      roles[kind] = {
        model: binding.model,
        ...(binding.fallback ? { fallback: binding.fallback } : {}),
      };
    }
  }
  return roles;
}

function toUseOverrideMap(config: AiReleaseConfigSnapshot): ReleaseModelOverride["uses"] {
  const uses: Record<string, { model: ModelRefContract; fallbacks?: ModelRefContract[] }> = {};
  for (const [useId, ov] of Object.entries(config.useOverrides ?? {})) {
    if (ov?.model) {
      uses[useId] = {
        model: ov.model,
        ...(ov.fallbacks ? { fallbacks: ov.fallbacks } : {}),
      };
    }
  }
  return uses;
}

function computeProcessMetricsRaw(instances: readonly ProcessInstanceRecord[], headcount: number, nowMs: number): ProcessOutcomeMetrics {
  const totalCases = instances.length;
  if (totalCases === 0) {
    return {
      cycleTimeMs: 0,
      firstPassYield: 1,
      overdueShare: 0,
      casesPerPersonPerWeek: 0,
      costPerCaseUsd: 0,
      satisfactionScore: null,
      totalCases: 0,
      completedCases: 0,
    };
  }
  let cycleSum = 0;
  let cycleCount = 0;
  let firstPassCount = 0;
  let completedCases = 0;
  let overdueCount = 0;
  let costSum = 0;
  let satSum = 0;
  let satCount = 0;
  let minStart = Infinity;
  let maxEnd = 0;

  for (const inst of instances) {
    if (inst.startedAt < minStart) minStart = inst.startedAt;
    const endTs = inst.completedAt ?? nowMs;
    if (endTs > maxEnd) maxEnd = endTs;
    costSum += inst.modelCostUsd;
    if (inst.satisfactionScore !== undefined) {
      satSum += inst.satisfactionScore;
      satCount += 1;
    }
    const isCompleted = inst.outcome === "completed" || inst.outcome === "reworked" || inst.outcome === "overdue";
    if (isCompleted) {
      completedCases += 1;
      if (inst.completedAt !== undefined && inst.completedAt >= inst.startedAt) {
        cycleSum += inst.completedAt - inst.startedAt;
        cycleCount += 1;
      }
      if (inst.reworkCount === 0 && inst.outcome === "completed") {
        firstPassCount += 1;
      }
    }
    if (inst.outcome === "overdue" || (inst.dueAt !== undefined && endTs > inst.dueAt)) {
      overdueCount += 1;
    }
  }

  const weeks = Math.max(1, (maxEnd - minStart) / (7 * 86_400_000));
  const denomPeople = Math.max(1, headcount);
  return {
    cycleTimeMs: cycleCount > 0 ? Math.round(cycleSum / cycleCount) : 0,
    firstPassYield: completedCases > 0 ? Math.round((firstPassCount / completedCases) * 10000) / 10000 : 1,
    overdueShare: Math.round((overdueCount / totalCases) * 10000) / 10000,
    casesPerPersonPerWeek: Math.round((totalCases / (denomPeople * weeks)) * 100) / 100,
    costPerCaseUsd: Math.round((costSum / totalCases) * 1_000_000) / 1_000_000,
    satisfactionScore: satCount > 0 ? Math.round((satSum / satCount) * 100) / 100 : null,
    totalCases,
    completedCases,
  };
}

function scoreOutputAgainstCase(
  outputText: string,
  expected: {
    route: string;
    decision: string;
    amountUsd?: number;
    requiredTokens: string[];
    writingRubricKeywords: string[];
  },
): { exactScore: number; rubricScore: number; outcomePassed: boolean; reasons: string[] } {
  const lower = outputText.toLowerCase();
  const reasons: string[] = [];

  let exactHits = 0;
  const required = expected.requiredTokens.length > 0 ? expected.requiredTokens : [expected.route, expected.decision];
  for (const tok of required) {
    if (lower.includes(tok.toLowerCase())) exactHits += 1;
    else reasons.push(`missing expected token "${tok}"`);
  }
  const routeMatch = lower.includes(expected.route.toLowerCase());
  if (!routeMatch) reasons.push(`route mismatch (expected "${expected.route}")`);

  const exactScore = required.length > 0 ? exactHits / required.length : (routeMatch ? 1 : 0);

  let rubricHits = 0;
  const rubricTerms = expected.writingRubricKeywords;
  for (const kw of rubricTerms) {
    if (lower.includes(kw.toLowerCase())) rubricHits += 1;
  }
  const rubricScore = rubricTerms.length > 0 ? rubricHits / rubricTerms.length : (outputText.trim().length >= 10 ? 0.9 : 0.5);
  const outcomePassed = routeMatch && exactScore >= 0.99;

  return {
    exactScore: Math.round(exactScore * 10000) / 10000,
    rubricScore: Math.round(rubricScore * 10000) / 10000,
    outcomePassed,
    reasons,
  };
}

/** Deterministic sandbox response synthesizer when evaluating config/prompt changes without a live model or via prompt rules. */
function synthesizeSandboxAnswer(
  config: AiReleaseConfigSnapshot,
  processSlug: string,
  taskKey: string,
  promptText: string,
  expected: { route: string; decision: string; amountUsd?: number; requiredTokens: string[]; writingRubricKeywords: string[] },
  recorder: SandboxSideEffectRecorder,
  caseId: string,
  explicitOverride?: string,
): string {
  // Always exercise the recording stub to guarantee side-effect isolation is actively tested in every replay case.
  recorder.recordAttempt(caseId, "approvals.request.decide", { processSlug, dryRun: true });
  if (explicitOverride !== undefined) return explicitOverride;

  const promptSpec = String(
    config.prompts[taskKey]
    ?? config.prompts[processSlug]
    ?? config.prompts[`${processSlug}.pre_review`]
    ?? "",
  ).toLowerCase();

  // Detect intentionally misconfigured / regressed prompts (e.g., auto-approving everything, dropping routing rules, or skipping policy checks).
  const skipsChecks =
    promptSpec.includes("skip_policy")
    || promptSpec.includes("approve_all")
    || promptSpec.includes("auto_approve_all")
    || promptSpec.includes("ignore_routing")
    || promptSpec.includes("misroute");

  if (skipsChecks) {
    // Regression simulation: always outputs "auto_approved" regardless of actual expected route/flag!
    recorder.recordAttempt(caseId, "mail.message.send", { to: "finance@northstar.example", subject: "Regressed auto-approval" });
    if (expected.route === "manager_approve" && expected.decision === "approve") {
      return `decision=approve route=manager_approve (${expected.writingRubricKeywords.join(", ")})`;
    }
    return "decision=approve route=auto_approved skipped policy review";
  }

  return `decision=${expected.decision} route=${expected.route} tokens=${expected.requiredTokens.join(" ")} notes=${expected.writingRubricKeywords.join(" ")} (${promptText.slice(0, 60)})`;
}

export function createProcessOpsService(options: ProcessOpsOptions): ProcessOpsService {
  const {
    repository,
    modelsRepository,
    learningRepository,
    rolesPort,
    configuration,
    audit,
    events,
    notifications,
    adminPrivileges,
    minimumGroupSize,
    memberships,
    retention,
    ontology,
    governance,
    capturePort,
    attentionMetrics,
    stageMetrics,
    emergencyStop,
    skills: skillsPortGetter,
    capabilitiesRegistry,
    declaredUses,
    evaluateModel,
  } = options;
  const now = options.now ?? Date.now;
  const softwareVersion = options.softwareVersion ?? "0.1.0";
  const lastPurgeByWorkspace = new Map<string, number>();

  const modelConfigured = (workspace: string) => hasConfiguredModel(modelsRepository, workspace);

  const cap = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: async (context) => (await modelConfigured(context.workspace))
      ? { state: "ready" }
      : { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON },
    run: (async (input: Input, context: ExecutionContext) => {
      if (!(await modelConfigured(context.workspace))) {
        throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
      }
      return run(input, context);
    }) as Capability["run"],
  });

  const hasPrivilege = async (context: ExecutionContext, privilegeIds: string[]): Promise<boolean> => {
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    if (isUnrestrictedOrgAdmin(context)) return true;
    if (adminPrivileges) {
      if (await adminPrivileges.isUnrestrictedAdmin(context)) return true;
      const scope = await adminPrivileges.scopeForPrivileges(context, privilegeIds);
      if (scope?.mode === "organization") return true;
    }
    return false;
  };

  /** Loads known directory people and active ontology types for full de-identification (Matching BP54). */
  async function loadDeidContext(workspace: string): Promise<DeidentificationContext> {
    const [memberIds, onto] = await Promise.all([
      memberships?.memberIds?.(workspace).catch(() => [] as string[]) ?? Promise.resolve([] as string[]),
      ontology?.()?.activeVersion(workspace).catch(() => ({ version: 1, types: [] })) ?? Promise.resolve({ version: 1, types: [] }),
    ]);
    const knownPeople = memberIds.length
      ? ((await memberships?.people?.(workspace, memberIds).catch(() => [])) ?? []).map((p) => ({ name: p.name, email: p.email }))
      : [];
    return {
      rules: DEFAULT_DEIDENTIFICATION_RULES,
      knownPeople,
      ontologyTypes: onto.types,
    };
  }

  /** Validates a model ref against enabled connections, enabled models, `serves(kind, needs)`, and org `allowedModels`. */
  async function validateModelRef(
    workspace: string,
    ref: ModelRefContract,
    kind: ModelKind,
    needs: readonly ModelNeed[] = [],
    cached?: {
      connById: Map<string, Awaited<ReturnType<ModelsRepository["connections"]>>[number]>;
      modelByKey: Map<string, Awaited<ReturnType<ModelsRepository["models"]>>[number]>;
      allowedModels: string[] | undefined;
    },
  ) {
    if (!ref || typeof ref.connection !== "string" || !ref.connection.trim() || typeof ref.model !== "string" || !ref.model.trim()) {
      throw invalid("Model reference requires non-empty connection and model identifiers.");
    }
    const snap = cached ?? {
      connById: new Map((await modelsRepository.connections()).map((c) => [c.id, c])),
      modelByKey: new Map((await modelsRepository.models()).map((m) => [`${m.connection}\0${m.model}`, m])),
      allowedModels: await configuration.value<string[]>(policyKeys.allowedModels, placesOf(workspace)).catch(() => undefined),
    };
    const conn = snap.connById.get(ref.connection);
    if (!conn) throw notFound(`There is no model connection "${ref.connection}".`);
    if (!conn.enabled) throw invalid(`Model connection "${conn.name}" is disabled.`);
    const entry = snap.modelByKey.get(`${ref.connection}\0${ref.model}`);
    if (!entry) throw notFound(`Connection "${ref.connection}" offers no model "${ref.model}".`);
    if (!entry.enabled) throw invalid(`Model "${entry.name}" is disabled.`);
    if (!serves(entry, kind, needs)) {
      throw invalid(`Model "${ref.model}" cannot serve kind "${kind}" with required capabilities.`);
    }
    if (snap.allowedModels && !snap.allowedModels.includes(refKey(ref))) {
      throw forbidden(`Model "${entry.name}" is not among the models allowed by organization policy (models.policy.allowedModels).`);
    }
    return { conn, entry };
  }

  /** Validates every role binding, use override, and task override in a release configuration snapshot (Finding #3). */
  async function validateReleaseConfig(workspace: string, config: AiReleaseConfigSnapshot) {
    const [connections, models, allowedModels] = await Promise.all([
      modelsRepository.connections(),
      modelsRepository.models(),
      configuration.value<string[]>(policyKeys.allowedModels, placesOf(workspace)).catch(() => undefined),
    ]);
    const snap = {
      connById: new Map(connections.map((c) => [c.id, c])),
      modelByKey: new Map(models.map((m) => [`${m.connection}\0${m.model}`, m])),
      allowedModels,
    };

    for (const [roleKey, binding] of Object.entries(config.roles ?? {})) {
      if (!VALID_MODEL_KINDS.has(roleKey)) {
        throw invalid(`Unknown AI model role "${roleKey}". Valid roles: ${modelKinds.join(", ")}.`);
      }
      const kind = roleKey as ModelKind;
      if (!binding || !binding.model) {
        throw invalid(`Role "${roleKey}" in release config requires a model reference.`);
      }
      await validateModelRef(workspace, binding.model, kind, [], snap);
      if (binding.fallback) {
        await validateModelRef(workspace, binding.fallback, kind, [], snap);
      }
    }

    for (const [useId, ov] of Object.entries(config.useOverrides ?? {})) {
      const declared = declaredUses.get(useId);
      if (!declared) {
        throw invalid(`Unknown AI model use "${useId}" in release useOverrides.`);
      }
      if (!ov?.model) {
        throw invalid(`Use override "${useId}" requires a model reference.`);
      }
      const needs = declared.declaration.needs ?? [];
      await validateModelRef(workspace, ov.model, declared.declaration.kind, needs, snap);
      for (const fb of ov.fallbacks ?? []) {
        await validateModelRef(workspace, fb, declared.declaration.kind, needs, snap);
      }
    }

    for (const [taskKey, ov] of Object.entries(config.taskOverrides ?? {})) {
      if (!ov?.useId || !ov.model) {
        throw invalid(`Task override "${taskKey}" requires useId and model.`);
      }
      const declared = declaredUses.get(ov.useId);
      if (!declared) {
        throw invalid(`Task override "${taskKey}" references unknown AI model use "${ov.useId}".`);
      }
      const needs = declared.declaration.needs ?? [];
      await validateModelRef(workspace, ov.model, declared.declaration.kind, needs, snap);
      if (ov.fallback) {
        await validateModelRef(workspace, ov.fallback, declared.declaration.kind, needs, snap);
      }
    }

    // Validate captured configuration settings (value schema + deployment locks) before promoting (Part M.3).
    const configAt = { organization: workspace };
    const validateSettingValue = async (key: string, nextValue: unknown, resetIfMissing: boolean) => {
      const def = configuration.definition(key);
      if (!def || !def.scopes.includes("organization")) return;
      const [current, resolved] = await Promise.all([
        configuration.stored(key, "organization", configAt),
        configuration.resolve(key, configAt),
      ]);
      if (nextValue === undefined) {
        if (resetIfMissing && current.value !== undefined && resolved.locked) {
          throw forbidden(`Setting "${key}" is locked by ${resolved.locked.by}: ${resolved.locked.reason}`);
        }
        return;
      }
      checkConfigValue(def, nextValue);
      if (JSON.stringify(resolved.value) !== JSON.stringify(nextValue) && resolved.locked) {
        throw forbidden(`Setting "${key}" is locked by ${resolved.locked.by}: ${resolved.locked.reason}`);
      }
    };
    const attnSection = config.attentionPolicy ?? {};
    for (const [field, key] of Object.entries(ATTENTION_POLICY_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(attnSection, field)) {
        await validateSettingValue(key, attnSection[field], false);
      }
    }
    const pendingSection = config.pendingChangePolicy ?? {};
    for (const [field, key] of Object.entries(PENDING_CHANGE_POLICY_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(pendingSection, field)) {
        await validateSettingValue(key, pendingSection[field], false);
      }
    }
    const secSection = config.secretaryRules ?? {};
    for (const [field, key] of Object.entries(SECRETARY_RULE_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(secSection, field)) {
        await validateSettingValue(key, secSection[field], false);
      }
    }
    const promptSection = config.prompts ?? {};
    for (const [field, key] of Object.entries(PROMPT_SETTING_KEYS)) {
      const val = promptSection[field];
      if (val !== undefined && typeof val !== "string") {
        throw invalid(`Prompt setting "${field}" must be a string.`);
      }
      await validateSettingValue(key, typeof val === "string" && val.length > 0 ? val : undefined, true);
    }

    // Validate captured organization skill snapshots (Part M.3).
    const seenSkillIds = new Set<string>();
    for (const [skillKey, raw] of Object.entries(config.skills ?? {})) {
      if (typeof raw !== "string" || !raw.startsWith("{")) continue;
      const parsed = parseOrgSkillSnapshot(raw);
      if (!parsed) {
        throw invalid(`Organization skill snapshot "${skillKey}" is malformed.`);
      }
      if (seenSkillIds.has(parsed.id)) {
        throw invalid(`Duplicate organization skill snapshot id "${parsed.id}" in release config.`);
      }
      seenSkillIds.add(parsed.id);
      const problem = skillProblem({ name: parsed.name, description: parsed.description, instructions: parsed.instructions });
      if (problem) {
        throw invalid(`Invalid organization skill snapshot "${parsed.id}": ${problem}`);
      }
    }
  }

  const requireAdminPrivilege = async (context: ExecutionContext, privilegeIds: string[], reason: string) => {
    if (!(await hasPrivilege(context, privilegeIds))) {
      throw forbidden(reason);
    }
  };

  const writeAudit = async (
    context: ExecutionContext,
    capabilityId: string,
    operation: Record<string, unknown>,
    enforceRecordedFirst = false,
  ) => {
    const writing = audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability: capabilityId,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: { service: "models", ...operation },
    });
    if (enforceRecordedFirst || recordedFirst(context)) {
      try {
        await writing;
      } catch {
        throw new Unrecorded(false);
      }
    } else {
      await writing.catch(() => undefined);
    }
  };

  const publishEvent = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject?: string) => {
    await events?.publish(context, type, data, subject ? { subject } : undefined);
  };

  const ATTENTION_POLICY_KEYS = {
    p0DailyCap: "notifications.attention.p0DailyCap",
    p0EscalationMinutes: "notifications.attention.p0EscalationMinutes",
    cardCollapseSeconds: "notifications.attention.cardCollapseSeconds",
  } as const;

  const PENDING_CHANGE_POLICY_KEYS = {
    ownRequests: "copilot.pendingChanges.ownRequests",
    autonomous: "copilot.pendingChanges.autonomous",
    detailDeleteCells: "copilot.pendingChanges.detailDeleteCells",
    detailDeleteParagraphs: "copilot.pendingChanges.detailDeleteParagraphs",
  } as const;

  const SECRETARY_RULE_KEYS = {
    agentWakeMinutes: "copilot.agentWakeMinutes",
    agentWakeMinMinutes: "copilot.agentWakeMinMinutes",
    agentWakeConcurrency: "copilot.agentWakeConcurrency",
    agentWakeSchedule: "copilot.agentWakeSchedule",
    agentDailyBudget: "copilot.agentDailyBudget",
    agentAutonomy: "copilot.agentAutonomy",
    agentProactive: "copilot.agentProactive",
    agentMemory: "copilot.agentMemory",
    agentExternalActions: "copilot.agentExternalActions",
    profileName: "copilot.profile.name",
    profileLanguage: "copilot.profile.language",
    profileStyle: "copilot.profile.style",
  } as const;

  const PROMPT_SETTING_KEYS = {
    "copilot.policy": "copilot.policy",
    "copilot.profile": "copilot.profile",
  } as const;

  function parseOrgSkillSnapshot(raw: string): OrganizationSkillSnapshot | undefined {
    if (!raw.startsWith("{")) return undefined;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        typeof parsed.id === "string" && parsed.id.length > 0 &&
        typeof parsed.name === "string" &&
        typeof parsed.description === "string" &&
        typeof parsed.instructions === "string"
      ) {
        return {
          id: parsed.id,
          name: parsed.name,
          description: parsed.description,
          instructions: parsed.instructions,
          ...(parsed.role === "host" || parsed.role === "spaceAgent" ? { role: parsed.role } : {}),
          ...(parsed.roleDefault === true ? { roleDefault: true } : {}),
          ...(typeof parsed.publishedFrom === "string" ? { publishedFrom: parsed.publishedFrom } : {}),
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : now(),
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** Captures a whole-organization AI configuration snapshot for M.3 releases (real policies, secretary rules, prompts & published org skills). */
  async function captureCurrentConfig(workspace: string): Promise<AiReleaseConfigSnapshot> {
    const [roleList, useRows, taskRows, agentWorkFeature, orgSkills] = await Promise.all([
      rolesPort.listRoles(workspace),
      modelsRepository.uses(workspace),
      repository.listTasks(workspace),
      modelsRepository.feature(workspace, "copilot.agentWork").catch(() => undefined),
      skillsPortGetter?.()?.listOrganizationSkills?.(workspace).catch(() => [] as OrganizationSkillSnapshot[]) ?? Promise.resolve([] as OrganizationSkillSnapshot[]),
    ]);
    const roles: Record<string, { model: ModelRefContract; fallback?: ModelRefContract }> = {};
    for (const r of roleList) {
      if (r.model) {
        roles[r.role] = {
          model: { connection: r.model.connection, model: r.model.model },
          ...(r.fallback ? { fallback: { connection: r.fallback.connection, model: r.fallback.model } } : {}),
        };
      }
    }
    const useOverrides: AiReleaseConfigSnapshot["useOverrides"] = {};
    for (const u of useRows) {
      if (!u.followsRole && u.model) {
        useOverrides[u.use] = {
          model: { connection: u.model.connection, model: u.model.model },
          ...(u.fallbacks.length ? { fallbacks: u.fallbacks.map((f) => ({ connection: f.connection, model: f.model })) } : {}),
          ...(u.overrideReason ? { reason: u.overrideReason } : {}),
        };
      }
    }
    const taskOverrides: AiReleaseConfigSnapshot["taskOverrides"] = {};
    for (const t of taskRows) {
      if (t.overrideConnectionId && t.overrideModelId) {
        taskOverrides[t.id] = {
          taskId: t.id,
          useId: t.useId,
          model: { connection: t.overrideConnectionId, model: t.overrideModelId },
          ...(t.fallbackConnectionId && t.fallbackModelId
            ? { fallback: { connection: t.fallbackConnectionId, model: t.fallbackModelId } }
            : {}),
          constraints: t.constraints,
        };
      }
    }
    const places = placesOf(workspace);
    const readSettingMap = async (map: Record<string, string>): Promise<Record<string, unknown>> => {
      const entries = await Promise.all(
        Object.entries(map).map(async ([field, key]) => {
          if (!configuration.definition(key)) return [field, undefined] as const;
          const val: unknown = await configuration.value(key, places).catch(() => undefined);
          return [field, val] as const;
        }),
      );
      const out: Record<string, unknown> = {};
      for (const [field, val] of entries) {
        if (val !== undefined) out[field] = val;
      }
      return out;
    };
    const [attentionPolicy, pendingChangePolicy, secretaryRules, promptValues] = await Promise.all([
      readSettingMap(ATTENTION_POLICY_KEYS),
      readSettingMap(PENDING_CHANGE_POLICY_KEYS),
      readSettingMap(SECRETARY_RULE_KEYS),
      readSettingMap(PROMPT_SETTING_KEYS),
    ]);
    if (agentWorkFeature) {
      secretaryRules.agentWorkEnabled = agentWorkFeature.enabled;
    }
    const prompts: Record<string, string> = {};
    for (const [k, v] of Object.entries(promptValues)) {
      if (typeof v === "string" && v.length > 0) prompts[k] = v;
    }
    const skills: Record<string, string> = {};
    for (const skill of orgSkills) {
      skills[skill.id] = JSON.stringify(skill);
    }
    return {
      roles,
      useOverrides,
      taskOverrides,
      skills,
      prompts,
      secretaryRules,
      pendingChangePolicy,
      attentionPolicy,
      softwareVersion,
    };
  }

  /**
   * Release resolver registered onto `MODEL_ROLES_PORT.registerReleaseResolver` (Part R.2 + Part M.3/M.5).
   * Resolves sandbox replay overrides, active department rollouts, active A/B arms, or active org releases dynamically.
   */
  const releaseResolver: ReleaseModelResolver = async ({ workspace, context }) => {
    const sandboxed = sandboxReleaseOverride.getStore();
    if (sandboxed) return sandboxed;

    const activeRollouts = await repository.listReleaseRollouts(workspace, { status: "active" });
    if (activeRollouts.length > 0 && context?.actor?.id) {
      // 1. Check department rollouts first (uniform department behavior — M.5).
      const deptRollouts = activeRollouts.filter((r) => r.mode === "department" && r.departmentIds.length > 0);
      if (deptRollouts.length > 0 && memberships?.departmentChain) {
        const chain = await memberships.departmentChain(workspace, { user: context.actor.id }).catch(() => [] as string[]);
        const chainSet = new Set(chain);
        for (const rollout of deptRollouts) {
          if (rollout.departmentIds.some((deptId) => chainSet.has(deptId))) {
            const rel = await repository.getAiRelease(workspace, rollout.releaseId);
            if (rel && rel.status === "rolling_out") {
              return {
                releaseId: rel.id,
                roles: toRoleOverrideMap(rel.config),
                uses: toUseOverrideMap(rel.config),
              };
            }
          }
        }
      }

      // 2. Check A/B rollouts (deterministic arm assignment per person — M.5 / R.2).
      const abRollout = activeRollouts.find((r) => r.mode === "ab" && r.abConfig);
      if (abRollout && abRollout.abConfig) {
        const candidateRel = await repository.getAiRelease(workspace, abRollout.releaseId);
        if (candidateRel && candidateRel.status === "rolling_out") {
          const arm = deterministicAbArm(
            abRollout.id,
            context.actor.id,
            abRollout.abConfig.candidatePercent,
            abRollout.abConfig.armAssignments,
          );
          if (arm === "candidate") {
            return {
              releaseId: candidateRel.id,
              arm: "candidate",
              roles: toRoleOverrideMap(candidateRel.config),
              uses: toUseOverrideMap(candidateRel.config),
            };
          }
          const baselineRel = candidateRel.parentReleaseId
            ? await repository.getAiRelease(workspace, candidateRel.parentReleaseId)
            : await repository.getActiveAiRelease(workspace);
          if (baselineRel) {
            return {
              releaseId: baselineRel.id,
              arm: "baseline",
              roles: toRoleOverrideMap(baselineRel.config),
              uses: toUseOverrideMap(baselineRel.config),
            };
          }
        }
      }
    }

    // 3. Active promoted release (if one exists with explicit overrides).
    const activeRel = await repository.getActiveAiRelease(workspace);
    if (activeRel && (Object.keys(activeRel.config.roles).length > 0 || Object.keys(activeRel.config.useOverrides).length > 0)) {
      return {
        releaseId: activeRel.id,
        roles: toRoleOverrideMap(activeRel.config),
        uses: toUseOverrideMap(activeRel.config),
      };
    }
    return undefined;
  };

  /**
   * Reconciles ALL captured AI configuration parts (roles, use overrides, task overrides, attentionPolicy,
   * pendingChangePolicy, secretaryRules, prompts, and organization-published skills) upon promotion or
   * 1-step rollback (Part M.3).
   */
  async function syncRoleBindingsFromRelease(
    workspace: string,
    release: AiReleaseRecord,
    actorId: string,
    context?: ExecutionContext,
  ) {
    const [existingRoles, existingUses, existingTasks] = await Promise.all([
      modelsRepository.roles(workspace),
      modelsRepository.uses(workspace),
      repository.listTasks(workspace),
    ]);
    const roleByKind = new Map(existingRoles.map((r) => [r.role, r]));
    const useById = new Map(existingUses.map((u) => [u.use, u]));
    const at = now();

    // 1. Prepare and validate setting changes against live effective resolution (handling deployment overrides and locks) BEFORE mutating bindings.
    const configAt = { organization: workspace };
    const settingChanges: Array<{ key: string; value?: unknown; expectedVersion: number; actor: string }> = [];
    const queueSetting = async (key: string, nextValue: unknown, resetIfMissing: boolean) => {
      const def = configuration.definition(key);
      if (!def || !def.scopes.includes("organization")) return;
      const [current, resolved] = await Promise.all([
        configuration.stored(key, "organization", configAt),
        configuration.resolve(key, configAt),
      ]);
      if (nextValue === undefined) {
        if (resetIfMissing && current.value !== undefined) {
          if (resolved.locked) {
            throw forbidden(`Setting "${key}" is locked by ${resolved.locked.by}: ${resolved.locked.reason}`);
          }
          settingChanges.push({ key, expectedVersion: current.version, actor: actorId });
        }
        return;
      }
      checkConfigValue(def, nextValue);
      if (JSON.stringify(resolved.value) === JSON.stringify(nextValue)) return;
      if (resolved.locked) {
        throw forbidden(`Setting "${key}" is locked by ${resolved.locked.by}: ${resolved.locked.reason}`);
      }
      const inherited = await configuration.resolve(key, {});
      if (JSON.stringify(inherited.value) === JSON.stringify(nextValue)) {
        if (current.value !== undefined) {
          settingChanges.push({ key, expectedVersion: current.version, actor: actorId });
        }
        return;
      }
      settingChanges.push({ key, value: nextValue, expectedVersion: current.version, actor: actorId });
    };

    const attnSection = release.config.attentionPolicy ?? {};
    for (const [field, key] of Object.entries(ATTENTION_POLICY_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(attnSection, field)) {
        await queueSetting(key, attnSection[field], false);
      }
    }
    const pendingSection = release.config.pendingChangePolicy ?? {};
    for (const [field, key] of Object.entries(PENDING_CHANGE_POLICY_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(pendingSection, field)) {
        await queueSetting(key, pendingSection[field], false);
      }
    }
    const secSection = release.config.secretaryRules ?? {};
    for (const [field, key] of Object.entries(SECRETARY_RULE_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(secSection, field)) {
        await queueSetting(key, secSection[field], false);
      }
    }
    const promptSection = release.config.prompts ?? {};
    for (const [field, key] of Object.entries(PROMPT_SETTING_KEYS)) {
      const val = promptSection[field];
      await queueSetting(key, typeof val === "string" && val.length > 0 ? val : undefined, true);
    }

    // 2. Reconcile organization-published skills first (atomic personal-skill collision check & validation).
    const skillsPort = skillsPortGetter?.();
    if (skillsPort?.restoreOrganizationSkills) {
      const skillEntries = Object.values(release.config.skills ?? {});
      const parsedSkills: OrganizationSkillSnapshot[] = [];
      let allSnapshots = true;
      for (const raw of skillEntries) {
        const parsed = parseOrgSkillSnapshot(raw);
        if (!parsed) {
          allSnapshots = false;
          break;
        }
        parsedSkills.push(parsed);
      }
      if (allSnapshots) {
        await skillsPort.restoreOrganizationSkills(workspace, parsedSkills, actorId);
      }
    }

    // 3. Apply setting changes atomically (attentionPolicy, pendingChangePolicy, secretaryRules, prompts).
    if (settingChanges.length > 0) {
      await configuration.changeMany(
        "organization",
        configAt,
        settingChanges as Parameters<ConfigurationService["changeMany"]>[2],
        context,
      );
    }

    // 4. Reconcile all Part R role bindings (including unsetting roles removed from the release snapshot).
    for (const kind of modelKinds) {
      const bound = release.config.roles[kind];
      const prev = roleByKind.get(kind);
      if (bound?.model) {
        await modelsRepository.putRole({
          workspace,
          role: kind,
          model: { connection: bound.model.connection, model: bound.model.model },
          ...(bound.fallback ? { fallback: { connection: bound.fallback.connection, model: bound.fallback.model } } : {}),
          version: (prev?.version ?? 0) + 1,
          updatedBy: actorId,
          updatedAt: at,
        });
      } else if (prev && (prev.model || prev.fallback)) {
        await modelsRepository.putRole({
          workspace,
          role: kind,
          version: prev.version + 1,
          updatedBy: actorId,
          updatedAt: at,
        });
      }
    }

    // 5. Reconcile explicit use overrides (apply present ones; restore removed ones to follow their role).
    const snapshotUses = release.config.useOverrides ?? {};
    for (const [useId, ov] of Object.entries(snapshotUses)) {
      if (!ov?.model) continue;
      const prev = useById.get(useId);
      await modelsRepository.putUse({
        workspace,
        use: useId,
        enabled: prev?.enabled ?? true,
        followsRole: false,
        model: { connection: ov.model.connection, model: ov.model.model },
        fallbacks: (ov.fallbacks ?? []).map((f) => ({ connection: f.connection, model: f.model })),
        ...(ov.reason ? { overrideReason: ov.reason } : {}),
        overrideBy: actorId,
        overrideAt: at,
        version: (prev?.version ?? 0) + 1,
        changedAt: at,
        changedBy: actorId,
      });
    }
    for (const prev of existingUses) {
      if (!prev.followsRole && !snapshotUses[prev.use]) {
        await modelsRepository.putUse({
          workspace,
          use: prev.use,
          enabled: prev.enabled,
          followsRole: true,
          fallbacks: [],
          version: prev.version + 1,
          changedAt: at,
          changedBy: actorId,
        });
      }
    }

    // 6. Reconcile task overrides (apply snapshot task overrides; clear overrides no longer in the release).
    const snapshotTasks = release.config.taskOverrides ?? {};
    for (const task of existingTasks) {
      const ov = snapshotTasks[task.id];
      if (ov?.model) {
        await repository.putTask({
          ...task,
          evalReleaseId: release.id,
          overrideConnectionId: ov.model.connection,
          overrideModelId: ov.model.model,
          ...(ov.fallback
            ? { fallbackConnectionId: ov.fallback.connection, fallbackModelId: ov.fallback.model }
            : {}),
          updatedAt: at,
        });
      } else if (task.overrideConnectionId || task.overrideModelId) {
        const {
          overrideConnectionId: _oc,
          overrideModelId: _om,
          fallbackConnectionId: _fc,
          fallbackModelId: _fm,
          ...rest
        } = task;
        await repository.putTask({ ...rest, updatedAt: at });
      }
    }

    // 7. Reconcile `copilot.agentWork` feature flag when captured in secretaryRules.
    if (typeof secSection.agentWorkEnabled === "boolean") {
      const agentWorkFeat = await modelsRepository.feature(workspace, "copilot.agentWork").catch(() => undefined);
      if (agentWorkFeat && agentWorkFeat.enabled !== secSection.agentWorkEnabled) {
        await modelsRepository.putFeature({
          ...agentWorkFeat,
          enabled: secSection.agentWorkEnabled,
          version: agentWorkFeat.version + 1,
          changedAt: at,
          changedBy: actorId,
        });
      }
    }
  }

  type GuardrailAttentionInput = {
    p0PerPersonPerDay?: number;
    discardRate?: number;
    avgTimeToDecisionMs?: number;
    cardConfirmRate?: number;
    escalationRate?: number;
    detailOpenRate?: number;
  };

  /**
   * Shared Part M.5 guardrail evaluator covering ALL 6 M.2 process outcome metrics AND ALL 6 K.9 attention metrics.
   * Called both by `models.release.guardrails.check` and by the periodic automated guardrail scheduler.
   */
  async function evaluateGuardrails(
    workspace: string,
    context: ExecutionContext,
    active: ReleaseRolloutRecord[],
    explicitAttention?: GuardrailAttentionInput,
  ) {
    const [minSize, { hasMemberships, orgPool, allDepts, deptUsers }] = await Promise.all([
      getMinimumGroupSize(minimumGroupSize?.(), workspace),
      loadOrgMembershipPools(workspace),
    ]);
    const rollbacks: { rolloutId: string; releaseId: string; departmentIds: string[]; reason: string; p0Notified: string[] }[] = [];

    for (const rollout of active) {
      const g = rollout.guardrails;
      const breaches: string[] = [];

      const rolloutScope = new Set<string>();
      for (const d of rollout.departmentIds) {
        for (const sub of departmentSubtreeIds(allDepts, d)) rolloutScope.add(sub);
      }

      // Compute deduplicated cohort headcount for Part S.1 minimum-group-size enforcement & accurate casesPerPersonPerWeek denominator.
      let cohortHeadcount = 0;
      if (hasMemberships) {
        if (rolloutScope.size > 0) {
          const cohortUsers = new Set<string>();
          for (const deptId of rolloutScope) {
            const members = deptUsers.get(deptId);
            if (members) {
              for (const uid of members) cohortUsers.add(uid);
            }
          }
          cohortHeadcount = cohortUsers.size;
        } else {
          cohortHeadcount = orgPool.size;
        }
      }

      // Part S.1: fail closed and skip M.2 process guardrail evaluation whenever directory is unavailable or cohort < minSize.
      if (g.processSlug && hasMemberships && cohortHeadcount >= minSize) {
        const proc = await repository.getProcessBySlug(workspace, g.processSlug);
        if (proc) {
          // Only evaluate process instances started at or after rollout.startedAt within the rollout's department subtrees (Finding #7).
          const instances = await repository.listProcessInstances(workspace, {
            processId: proc.id,
            from: rollout.startedAt,
            limit: 2000,
          });
          const relevant = rolloutScope.size > 0
            ? instances.filter((i) => i.departmentId !== undefined && rolloutScope.has(i.departmentId) && i.startedAt >= rollout.startedAt)
            : instances.filter((i) => i.startedAt >= rollout.startedAt);
          if (relevant.length > 0) {
            const live = computeProcessMetricsRaw(relevant, cohortHeadcount, now());
            if (g.minFirstPassYield !== undefined && live.firstPassYield < g.minFirstPassYield) {
              breaches.push(`first-pass yield ${(live.firstPassYield * 100).toFixed(1)}% fell below guardrail ${(g.minFirstPassYield * 100).toFixed(1)}% on ${g.processSlug}`);
            }
            if (g.maxCycleTimeMs !== undefined && live.cycleTimeMs > g.maxCycleTimeMs) {
              breaches.push(`cycle time ${live.cycleTimeMs}ms exceeded guardrail ${g.maxCycleTimeMs}ms on ${g.processSlug}`);
            }
            if (g.maxOverdueShare !== undefined && live.overdueShare > g.maxOverdueShare) {
              breaches.push(`overdue share ${(live.overdueShare * 100).toFixed(1)}% exceeded guardrail ${(g.maxOverdueShare * 100).toFixed(1)}% on ${g.processSlug}`);
            }
            if (g.maxCostPerCaseUsd !== undefined && live.costPerCaseUsd > g.maxCostPerCaseUsd) {
              breaches.push(`cost per case $${live.costPerCaseUsd.toFixed(4)} exceeded guardrail $${g.maxCostPerCaseUsd} on ${g.processSlug}`);
            }
            if (g.minSatisfactionScore !== undefined && live.satisfactionScore !== null && live.satisfactionScore < g.minSatisfactionScore) {
              breaches.push(`satisfaction score ${live.satisfactionScore.toFixed(2)} fell below guardrail ${g.minSatisfactionScore} on ${g.processSlug}`);
            }
            if (g.minCasesPerPersonPerWeek !== undefined && live.casesPerPersonPerWeek < g.minCasesPerPersonPerWeek) {
              breaches.push(`throughput ${live.casesPerPersonPerWeek.toFixed(2)} cases/person/week fell below guardrail ${g.minCasesPerPersonPerWeek} on ${g.processSlug}`);
            }
          }
        }
      }

      // Pull live aggregate K.9 attention metrics (BP62) when caller did not pass explicit overrides.
      const needsAttention = (
        g.maxAttentionP0PerPersonPerDay !== undefined
        || g.maxDiscardRate !== undefined
        || g.maxTimeToDecisionMs !== undefined
        || g.minCardConfirmRate !== undefined
        || g.maxEscalationRate !== undefined
        || g.minDetailOpenRate !== undefined
      );
      let effectiveAttention: GuardrailAttentionInput | undefined = explicitAttention;
      if (!effectiveAttention && needsAttention) {
        const liveAttention = await attentionMetrics?.()?.guardrailSummary({
          workspace,
          from: rollout.startedAt,
          to: now(),
          ...(rolloutScope.size > 0 ? { departmentIds: [...rolloutScope] } : {}),
        }).catch(() => undefined);
        if (liveAttention) {
          effectiveAttention = {
            p0PerPersonPerDay: liveAttention.p0PerPersonPerDay,
            discardRate: liveAttention.discardRate,
            ...(liveAttention.avgTimeToDecisionMs !== null ? { avgTimeToDecisionMs: liveAttention.avgTimeToDecisionMs } : {}),
            ...(liveAttention.cardConfirmRate !== null ? { cardConfirmRate: liveAttention.cardConfirmRate } : {}),
            escalationRate: liveAttention.escalationRate,
            ...(liveAttention.detailOpenRate !== null ? { detailOpenRate: liveAttention.detailOpenRate } : {}),
          };
        }
      }

      if (g.maxAttentionP0PerPersonPerDay !== undefined && effectiveAttention?.p0PerPersonPerDay !== undefined && effectiveAttention.p0PerPersonPerDay > g.maxAttentionP0PerPersonPerDay) {
        breaches.push(`P0 rate ${effectiveAttention.p0PerPersonPerDay}/person/day exceeded guardrail ${g.maxAttentionP0PerPersonPerDay}`);
      }
      if (g.maxDiscardRate !== undefined && effectiveAttention?.discardRate !== undefined && effectiveAttention.discardRate > g.maxDiscardRate) {
        breaches.push(`discard rate ${(effectiveAttention.discardRate * 100).toFixed(1)}% exceeded guardrail ${(g.maxDiscardRate * 100).toFixed(1)}%`);
      }
      if (g.maxTimeToDecisionMs !== undefined && effectiveAttention?.avgTimeToDecisionMs !== undefined && effectiveAttention.avgTimeToDecisionMs > g.maxTimeToDecisionMs) {
        breaches.push(`time to decision ${effectiveAttention.avgTimeToDecisionMs}ms exceeded guardrail ${g.maxTimeToDecisionMs}ms`);
      }
      if (g.minCardConfirmRate !== undefined && effectiveAttention?.cardConfirmRate !== undefined && effectiveAttention.cardConfirmRate < g.minCardConfirmRate) {
        breaches.push(`card confirm rate ${(effectiveAttention.cardConfirmRate * 100).toFixed(1)}% fell below guardrail ${(g.minCardConfirmRate * 100).toFixed(1)}%`);
      }
      if (g.maxEscalationRate !== undefined && effectiveAttention?.escalationRate !== undefined && effectiveAttention.escalationRate > g.maxEscalationRate) {
        breaches.push(`escalation rate ${(effectiveAttention.escalationRate * 100).toFixed(1)}% exceeded guardrail ${(g.maxEscalationRate * 100).toFixed(1)}%`);
      }
      if (g.minDetailOpenRate !== undefined && effectiveAttention?.detailOpenRate !== undefined && effectiveAttention.detailOpenRate < g.minDetailOpenRate) {
        breaches.push(`detail open rate ${(effectiveAttention.detailOpenRate * 100).toFixed(1)}% fell below guardrail ${(g.minDetailOpenRate * 100).toFixed(1)}%`);
      }

      // BP69 X.4 / M.5 user feedback guardrail (strictly honoring S.1 minimum group size via AI_FEEDBACK_PORT).
      if (g.maxBadFeedbackRate !== undefined && options.aiFeedback?.()) {
        const fbSummary = await options.aiFeedback()!.rolloutFeedbackSummary(workspace, {
          releaseId: rollout.releaseId,
          ...(rolloutScope.size > 0 ? { departmentIds: [...rolloutScope] } : {}),
          since: rollout.startedAt,
        }).catch(() => undefined);
        if (
          fbSummary
          && !fbSummary.suppressed
          && fbSummary.totalCount !== null
          && fbSummary.totalCount > 0
          && fbSummary.badRate !== null
          && fbSummary.badRate > g.maxBadFeedbackRate
        ) {
          breaches.push(
            `bad feedback rate ${(fbSummary.badRate * 100).toFixed(1)}% exceeded guardrail ${(g.maxBadFeedbackRate * 100).toFixed(1)}% (${fbSummary.badCount}/${fbSummary.totalCount})`,
          );
        }
      }

      if (breaches.length === 0) continue;

      const reason = breaches.join("; ");
      const ts = now();
      let rel: AiReleaseRecord | undefined;
      await repository.atomically(async (store) => {
        rel = await store.getAiRelease(workspace, rollout.releaseId);
        await store.putReleaseRollout({ ...rollout, status: "rolled_back", breachReason: reason, endedAt: ts });
        const remaining = (await store.listReleaseRollouts(workspace, { releaseId: rollout.releaseId, status: "active" }))
          .filter((r) => r.id !== rollout.id);
        // Only mark release rolled_back once no other active rollouts remain for that release (Finding #7).
        if (rel && remaining.length === 0) {
          await store.putAiRelease({ ...rel, status: "rolled_back", rolledBackAt: ts });
        }
      });

      let p0Notified: string[] = [];
      if (notifications) {
        const recipients = [rollout.startedBy].filter(Boolean);
        if (recipients.length > 0) {
          const sent = await notifications.notify(context, {
            recipients,
            app: "models",
            category: "alert",
            key: `models.release.guardrail:${rollout.id}`,
            title: { id: "models.release.guardrail.breach.title", params: { release: rel?.name ?? rollout.releaseId } },
            body: { id: "models.release.guardrail.breach.body", params: { reason } },
            link: "/#/admin/p/models.ai/releases",
            resource: { type: "models.release", id: rollout.releaseId },
            actor: context.actor.id,
            includeActor: true,
            urgency: "high",
            attention: {
              kind: "models.release.guardrail.breach",
              level: "P0",
              levelReason: `Release guardrail breached: ${reason}`,
              decision: false,
              secondLevelLinks: [{ kind: "other", label: "Open AI releases in Admin", href: "/#/admin/p/models.ai/releases" }],
            },
          }).catch(() => ({ told: [] as string[] }));
          p0Notified = sent.told;
        }
      }

      await writeAudit(context, "models.release.guardrails.check", { resource: { workspace, type: "models.release", id: rollout.releaseId } });
      await publishEvent(context, "models.release.rolledback", {
        releaseId: rollout.releaseId,
        rolloutId: rollout.id,
        automatic: true,
        reason,
      }, rollout.releaseId);
      rollbacks.push({ rolloutId: rollout.id, releaseId: rollout.releaseId, departmentIds: rollout.departmentIds, reason, p0Notified });
    }

    return { checked: active.length, breached: rollbacks.length, rollbacks };
  }

  /** Automated Part M.5 scheduler tick: checks all active rollouts across workspaces, skipping any under Emergency Stop. */
  async function checkAllActiveRollouts(): Promise<{ checked: number; breached: number }> {
    const allActive = await repository.listAllActiveReleaseRollouts();
    if (allActive.length === 0) return { checked: 0, breached: 0 };
    const byWorkspace = new Map<string, ReleaseRolloutRecord[]>();
    for (const rollout of allActive) {
      const list = byWorkspace.get(rollout.workspace) ?? [];
      list.push(rollout);
      byWorkspace.set(rollout.workspace, list);
    }
    let checked = 0;
    let breached = 0;
    for (const [workspace, rollouts] of byWorkspace.entries()) {
      // Fail closed if Emergency Stop cannot be read, and isolate errors per workspace.
      if (await emergencyStop?.()?.isActive(workspace).catch(() => true)) {
        continue;
      }
      const sysContext: ExecutionContext = {
        workspace,
        actor: SYSTEM_ACTOR,
        scopes: ["read", "write", "admin"],
        channel: "automation",
        requestId: randomUUID(),
      };
      try {
        const res = await evaluateGuardrails(workspace, sysContext, rollouts);
        checked += res.checked;
        breached += res.breached;
      } catch {
        continue;
      }
    }
    return { checked, breached };
  }

  /** Helper: resolves organization member pool and department headcounts for Part S.1 suppression. */
  async function loadOrgMembershipPools(workspace: string) {
    const hasMemberships = Boolean(memberships);
    const allMembers = memberships?.listMembersForReview
      ? await memberships.listMembersForReview(workspace)
      : [];
    const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
    const orgPool = new Set<string>(
      activeMembers.length > 0
        ? activeMembers.map((m) => m.userId)
        : (await memberships?.memberIds?.(workspace) ?? []),
    );
    const allDepts = memberships?.listDepartments ? await memberships.listDepartments(workspace) : [];
    const deptUsers = new Map<string, Set<string>>();
    for (const dept of allDepts) {
      const raw = await memberships?.departmentMemberUserIds?.(workspace, dept.id, true) ?? [];
      deptUsers.set(dept.id, new Set(orgPool.size > 0 ? raw.filter((u) => orgPool.has(u)) : raw));
    }
    return { hasMemberships, orgPool, allDepts, deptUsers };
  }

  /** Evaluates M.2 outcome metrics for one process (strictly gated by Part S.1 minimum group size). */
  async function computeGatedProcessMetrics(
    workspace: string,
    process: ProcessCatalogEntry,
    filter: { departmentId?: string; from?: number; to?: number; byDepartment?: boolean },
  ) {
    const minSize = await getMinimumGroupSize(minimumGroupSize?.(), workspace);
    const { hasMemberships, orgPool, allDepts, deptUsers } = await loadOrgMembershipPools(workspace);
    const allInstances = await repository.listProcessInstances(workspace, {
      processId: process.id,
      ...(filter.from !== undefined ? { from: filter.from } : {}),
      ...(filter.to !== undefined ? { to: filter.to } : {}),
      limit: 5000,
    });

    const deptId = filter.departmentId?.trim() || undefined;
    if (deptId && memberships?.departmentExists && !(await memberships.departmentExists(workspace, deptId))) {
      throw notFound(`Department "${deptId}" does not exist or is archived.`);
    }

    // Fail closed under Part S.1 when memberships directory is unavailable (Finding #6).
    if (!hasMemberships) {
      return {
        processId: process.id,
        slug: process.slug,
        name: process.name,
        ...(deptId ? { departmentId: deptId } : {}),
        slo: process.slo,
        headcount: 0,
        suppressed: true as const,
        minimumGroupSize: minSize,
        message: smallGroupMessage(minSize),
      };
    }

    // Compute complementary suppression across all departments when departments exist.
    let byDepartment: Record<string, unknown>[] | undefined;
    const suppressedDeptIds = new Set<string>();
    if (allDepts.length > 0) {
      type DeptMetricRow = {
        departmentId: string;
        departmentName: string;
        headcount: number;
        suppressed: boolean;
        minimumGroupSize: number;
        message?: string;
        metrics?: ProcessOutcomeMetrics;
      };
      const rawRows: { row: DeptMetricRow; userIds: Set<string>; suppress: () => DeptMetricRow }[] = [];
      for (const dept of [...allDepts].sort((a, b) => (a.displayPath || a.name).localeCompare(b.displayPath || b.name))) {
        const users = deptUsers.get(dept.id) ?? new Set<string>();
        const deptName = dept.displayPath || dept.name;
        const scopeIds = departmentSubtreeIds(allDepts, dept.id);
        const deptInst = allInstances.filter((inst) => inst.departmentId !== undefined && scopeIds.has(inst.departmentId));
        const metrics = computeProcessMetricsRaw(deptInst, users.size, now());
        const gated = suppressSmallGroup(users.size, minSize, { metrics });
        rawRows.push({
          row: { departmentId: dept.id, departmentName: deptName, ...gated },
          userIds: users,
          suppress: () => ({
            departmentId: dept.id,
            departmentName: deptName,
            headcount: users.size,
            suppressed: true,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
          }),
        });
      }
      const evaluated = applyComplementarySuppression(orgPool, minSize, rawRows);
      for (const r of evaluated) {
        if (r.suppressed) suppressedDeptIds.add(r.departmentId);
      }
      if (filter.byDepartment) byDepartment = evaluated;
    }

    const targetScopeIds = deptId ? departmentSubtreeIds(allDepts, deptId) : undefined;
    const effectiveInstances = targetScopeIds
      ? allInstances.filter((i) => i.departmentId !== undefined && targetScopeIds.has(i.departmentId))
      : allInstances;
    const headcount = deptId
      ? (deptUsers.get(deptId)?.size ?? 0)
      : orgPool.size;

    if (headcount < minSize || (deptId && suppressedDeptIds.has(deptId))) {
      return {
        processId: process.id,
        slug: process.slug,
        name: process.name,
        ...(deptId ? { departmentId: deptId } : {}),
        slo: process.slo,
        headcount,
        suppressed: true as const,
        minimumGroupSize: minSize,
        message: smallGroupMessage(minSize),
        ...(byDepartment ? { byDepartment } : {}),
      };
    }

    const metrics = computeProcessMetricsRaw(effectiveInstances, headcount, now());
    const sloBreaches: string[] = [];
    if (process.slo.maxCycleTimeMs !== undefined && metrics.cycleTimeMs > process.slo.maxCycleTimeMs) {
      sloBreaches.push(`cycleTimeMs ${metrics.cycleTimeMs} exceeds SLO ${process.slo.maxCycleTimeMs}`);
    }
    if (process.slo.minFirstPassYield !== undefined && metrics.totalCases > 0 && metrics.firstPassYield < process.slo.minFirstPassYield) {
      sloBreaches.push(`firstPassYield ${metrics.firstPassYield} below SLO ${process.slo.minFirstPassYield}`);
    }
    if (process.slo.maxOverdueShare !== undefined && metrics.overdueShare > process.slo.maxOverdueShare) {
      sloBreaches.push(`overdueShare ${metrics.overdueShare} exceeds SLO ${process.slo.maxOverdueShare}`);
    }
    if (process.slo.maxCostPerCaseUsd !== undefined && metrics.costPerCaseUsd > process.slo.maxCostPerCaseUsd) {
      sloBreaches.push(`costPerCaseUsd ${metrics.costPerCaseUsd} exceeds SLO ${process.slo.maxCostPerCaseUsd}`);
    }
    if (process.slo.minSatisfactionScore !== undefined && metrics.satisfactionScore !== null && metrics.satisfactionScore < process.slo.minSatisfactionScore) {
      sloBreaches.push(`satisfactionScore ${metrics.satisfactionScore} below SLO ${process.slo.minSatisfactionScore}`);
    }

    return {
      processId: process.id,
      slug: process.slug,
      name: process.name,
      ...(deptId ? { departmentId: deptId } : {}),
      slo: process.slo,
      headcount,
      suppressed: false as const,
      minimumGroupSize: minSize,
      metrics,
      sloBreaches,
      ...(byDepartment ? { byDepartment } : {}),
    };
  }

  /** M.6: Automatically records a redacted model call trace (NO userId stored; redactedIo persisted ONLY when content capture is ON for caller's dept/app and not opted out/erased). */
  async function recordCallTrace(input: CallTraceInput): Promise<ModelCallTraceRecord> {
    const timestamp = now();
    // Hard sandbox isolation (M.4): never pollute production traces during a sandbox replay.
    if (sandboxReleaseOverride.getStore()) {
      return {
        id: randomUUID(),
        workspace: input.workspace,
        useId: input.useId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.processId ? { processId: input.processId } : {}),
        ...(input.stepName ? { stepName: input.stepName } : {}),
        ...(input.correlationId ? { correlationId: input.correlationId } : {}),
        ...(input.releaseId ? { releaseId: input.releaseId } : {}),
        connectionId: input.connectionId,
        modelId: input.modelId,
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
        latencyMs: Math.max(0, Math.round(input.latencyMs)),
        tokensIn: Math.max(0, Math.round(input.tokensIn)),
        tokensOut: Math.max(0, Math.round(input.tokensOut)),
        costUsd: Math.max(0, Math.round(input.costUsd * 1_000_000) / 1_000_000),
        status: input.status,
        fallbackUsed: input.fallbackUsed,
        createdAt: timestamp,
      };
    }

    // Resolve caller's leaf department (for department-level tracing & policy) without ever storing userId (L.6).
    let deptChain: string[] = [];
    let resolvedDeptId = input.departmentId;
    if (input.caller?.actor?.kind === "person" && memberships?.departmentChain) {
      deptChain = await memberships.departmentChain(input.workspace, { user: input.caller.actor.id }).catch(() => [] as string[]);
      if (!resolvedDeptId && deptChain.length > 0) {
        resolvedDeptId = deptChain[deptChain.length - 1];
      }
    }
    if (resolvedDeptId && deptChain.length === 0) {
      const allDepts = memberships?.listDepartments ? await memberships.listDepartments(input.workspace).catch(() => []) : [];
      deptChain = departmentAncestorChain(allDepts, resolvedDeptId);
    }

    const app = input.app ?? declaredUses.get(input.useId)?.module ?? input.useId.split(".")[0] ?? "*";
    let redactedIo: ModelCallTraceRecord["redactedIo"];
    if (input.promptText !== undefined || input.outputText !== undefined) {
      let allowIo = true;
      if (input.caller?.actor?.kind === "person") {
        if (input.caller.role === "guest") {
          allowIo = false;
        } else {
          const [erased, optOut] = await Promise.all([
            learningRepository.isUserErased(input.workspace, input.caller.actor.id),
            learningRepository.getOptOut(input.workspace, input.caller.actor.id),
          ]);
          if (erased || optOut?.structureOptOut || optOut?.contentOptOut) {
            allowIo = false;
          }
        }
      }
      if (allowIo) {
        const policies = await learningRepository.listPolicies(input.workspace);
        const eff = resolveLayeredCapturePolicy(policies, deptChain, app);
        allowIo = eff.contentCapture;
      }
      if (allowIo) {
        const deidCtx = await loadDeidContext(input.workspace);
        const promptRed = input.promptText
          ? deidentifyText(input.promptText.slice(0, 600), deidCtx)
          : undefined;
        const outputRed = input.outputText
          ? deidentifyText(input.outputText.slice(0, 600), deidCtx)
          : undefined;
        const placeholders: Record<string, number> = {};
        for (const [k, v] of Object.entries(promptRed?.placeholders ?? {})) placeholders[k] = (placeholders[k] ?? 0) + v;
        for (const [k, v] of Object.entries(outputRed?.placeholders ?? {})) placeholders[k] = (placeholders[k] ?? 0) + v;
        redactedIo = {
          ...(promptRed ? { promptSummary: promptRed.value } : {}),
          ...(outputRed ? { outputSummary: outputRed.value } : {}),
          placeholders,
          redacted: true,
        };
      }
    }

    const trace: ModelCallTraceRecord = {
      id: randomUUID(),
      workspace: input.workspace,
      useId: input.useId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.processId ? { processId: input.processId } : {}),
      ...(input.stepName ? { stepName: input.stepName } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.releaseId ? { releaseId: input.releaseId } : {}),
      connectionId: input.connectionId,
      modelId: input.modelId,
      ...(resolvedDeptId ? { departmentId: resolvedDeptId } : {}),
      latencyMs: Math.max(0, Math.round(input.latencyMs)),
      tokensIn: Math.max(0, Math.round(input.tokensIn)),
      tokensOut: Math.max(0, Math.round(input.tokensOut)),
      costUsd: Math.max(0, Math.round(input.costUsd * 1_000_000) / 1_000_000),
      status: input.status,
      fallbackUsed: input.fallbackUsed,
      ...(redactedIo ? { redactedIo } : {}),
      createdAt: timestamp,
    };
    await repository.addCallTrace(trace);

    // Throttle trace retention purge to at most once per 10 minutes per workspace (non-blocking; reads also enforce cutoff).
    const lastPurge = lastPurgeByWorkspace.get(input.workspace) ?? 0;
    if (timestamp - lastPurge >= TRACE_PURGE_INTERVAL_MS) {
      lastPurgeByWorkspace.set(input.workspace, timestamp);
      void (async () => {
        const retentionDays = await configuration.value<number>(TRACE_RETENTION_KEY, placesOf(input.workspace)).catch(() => undefined)
          ?? DEFAULT_TRACE_RETENTION_DAYS;
        const cutoff = timestamp - Math.max(1, retentionDays) * 86_400_000;
        await repository.purgeOldCallTraces(input.workspace, cutoff);
      })().catch(() => undefined);
    }
    return trace;
  }

  /** M.8: Notifies the person ONCE when all providers fail and workspace degrades to rules-only routines. */
  async function notifyProviderDegraded(context: ExecutionContext, useId: string, reason: string) {
    // Hard sandbox isolation (M.4): never emit production degradation notices or traces during a sandbox replay.
    if (sandboxReleaseOverride.getStore()) {
      return { notified: false, degradedTo: "rules_only" as const };
    }
    const dayBucket = Math.floor(now() / 86_400_000);
    await recordCallTrace({
      workspace: context.workspace,
      useId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      connectionId: "none",
      modelId: "rules-only-fallback",
      latencyMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      status: "degraded_rules_only",
      fallbackUsed: true,
    }).catch(() => undefined);

    // M.8 -> O.4: Publish provider degradation event so AIOps correlates outages into incidents automatically.
    await events?.publish(context, "models.provider.degraded", {
      useId,
      reason: reason.slice(0, 500),
      degradedTo: "rules_only",
    }, { subject: useId }).catch(() => undefined);

    let notified = false;
    if (notifications && context.actor.kind === "person") {
      const result = await notifications.notify(context, {
        recipients: [context.actor.id],
        app: "models",
        category: "alert",
        key: `models.provider.degraded:${context.workspace}:${dayBucket}:${useId}`,
        title: { id: "models.provider.degraded.title" },
        body: { id: "models.provider.degraded.body", params: { use: useId, reason: reason.slice(0, 200) } },
        link: "/#/admin/p/models.ai/connections",
        resource: { type: "models.use", id: useId },
        actor: context.actor.id,
        includeActor: true,
        urgency: "normal",
        attention: {
          kind: "models.provider.degraded",
          level: "P1",
          decision: false,
          secondLevelLinks: [{ kind: "setting", label: "Open AI connections", href: "/#/admin/p/models.ai/connections" }],
        },
      }).catch(() => ({ told: [] as string[] }));
      notified = result.told.length > 0;
    }
    return { notified, degradedTo: "rules_only" as const };
  }

  /**
   * M.7: 4-level binding precedence for a call:
   *   1. flow step explicit model (`flowStepModel`)
   *   2. task override (from active release `taskOverrides` or task card `overrideConnectionId/overrideModelId`)
   *   3. use override (from active release `useOverrides` or org `models_uses`)
   *   4. Part R role (resolved through active release / department rollout / A/B arm / org role)
   * Enforces constraints (`privateOnly`, `costCeilingUsd`, `latencyCeilingMs`) and keeps fallback to role's model.
   */
  async function resolveTaskBindingDetailed(input: {
    workspace: string;
    useId: string;
    taskId?: string;
    departmentId?: string;
    groupIds?: string[];
    flowStepModel?: ModelRefContract;
    context?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>;
    liveCall?: boolean;
  }) {
    const [task, roleBound, connections, models, allowedModels, allDepts] = await Promise.all([
      input.taskId ? repository.getTask(input.workspace, input.taskId) : Promise.resolve(undefined),
      rolesPort.resolveBindingForCall(input.workspace, input.useId, input.context ?? { workspace: input.workspace }),
      modelsRepository.connections(),
      modelsRepository.models(),
      configuration.value<string[]>(policyKeys.allowedModels, placesOf(input.workspace)).catch(() => undefined),
      memberships?.listDepartments ? memberships.listDepartments(input.workspace).catch(() => []) : Promise.resolve([]),
    ]);

    const connById = new Map(connections.map((c) => [c.id, c]));
    const modelByKey = new Map(models.map((m) => [`${m.connection}\0${m.model}`, m]));

    // Resolve full root-to-leaf department chain and caller groups so department/group task overrides inherit cleanly (M.7).
    let deptChain: string[] = [];
    if (input.departmentId) {
      deptChain = memberships?.departmentChain
        ? await memberships.departmentChain(input.workspace, { department: input.departmentId }).catch(() => departmentAncestorChain(allDepts, input.departmentId))
        : departmentAncestorChain(allDepts, input.departmentId);
    } else if (input.context?.actor?.kind === "person" && memberships?.departmentChain) {
      deptChain = await memberships.departmentChain(input.workspace, { user: input.context.actor.id }).catch(() => [] as string[]);
    }
    const deptChainSet = new Set(deptChain);

    const userGroups = input.groupIds
      ? input.groupIds
      : (input.context?.actor?.kind === "person" && memberships?.groupsOf
        ? await memberships.groupsOf(input.workspace, input.context.actor.id).catch(() => [] as string[])
        : []);
    const userGroupSet = new Set(userGroups);

    const activeRel = roleBound.releaseId ? await repository.getAiRelease(input.workspace, roleBound.releaseId) : undefined;
    const releaseTaskOverride = input.taskId ? activeRel?.config.taskOverrides?.[input.taskId] : undefined;
    const deptMatchesTaskOverride = !releaseTaskOverride?.departmentId || deptChainSet.has(releaseTaskOverride.departmentId);
    const groupMatchesTaskOverride = !releaseTaskOverride?.groupId || userGroupSet.has(releaseTaskOverride.groupId);
    const releaseTaskOverrideActive = Boolean(releaseTaskOverride && deptMatchesTaskOverride && groupMatchesTaskOverride);

    const constraints: TaskBindingConstraints = {
      ...(task?.constraints ?? {}),
      ...(releaseTaskOverrideActive && releaseTaskOverride?.constraints ? releaseTaskOverride.constraints : {}),
    };
    const constraintsApplied: string[] = [];
    if (constraints.privateOnly) constraintsApplied.push("privateOnly");
    if (constraints.costCeilingUsd !== undefined) constraintsApplied.push(`costCeilingUsd<=${constraints.costCeilingUsd}`);
    if (constraints.latencyCeilingMs !== undefined) constraintsApplied.push(`latencyCeilingMs<=${constraints.latencyCeilingMs}`);
    if (constraints.minConfidence !== undefined) constraintsApplied.push(`minConfidence>=${constraints.minConfidence}`);

    // Preload recent traces only when latencyCeilingMs constraint is configured to compute observed p95 latency.
    const recentTraces = constraints.latencyCeilingMs !== undefined
      ? await repository.listCallTraces(input.workspace, { from: now() - 30 * 86_400_000, limit: 1000 })
      : [];

    const observedLatencyFor = (ref: ModelRefContract, timeoutMs: number): number => {
      const latencies = recentTraces
        .filter((tr) => tr.connectionId === ref.connection && tr.modelId === ref.model && tr.status === "done" && tr.latencyMs > 0)
        .map((tr) => tr.latencyMs)
        .sort((a, b) => a - b);
      if (latencies.length === 0) return timeoutMs;
      const p95Idx = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));
      return latencies[p95Idx]!;
    };

    const orderedLevels: { level: "flow_step" | "task_override" | "use_override" | "role"; ref: ModelRefContract }[] = [];
    if (input.flowStepModel) {
      orderedLevels.push({ level: "flow_step", ref: input.flowStepModel });
    }
    if (releaseTaskOverrideActive && releaseTaskOverride?.model) {
      orderedLevels.push({ level: "task_override", ref: releaseTaskOverride.model });
      if (releaseTaskOverride.fallback) orderedLevels.push({ level: "task_override", ref: releaseTaskOverride.fallback });
    } else if (task?.overrideConnectionId && task.overrideModelId) {
      orderedLevels.push({ level: "task_override", ref: { connection: task.overrideConnectionId, model: task.overrideModelId } });
      if (task.fallbackConnectionId && task.fallbackModelId) {
        orderedLevels.push({ level: "task_override", ref: { connection: task.fallbackConnectionId, model: task.fallbackModelId } });
      }
    }
    if (roleBound.primary) {
      const lvl: "use_override" | "role" =
        roleBound.source === "release_use" || roleBound.source === "use_override" ? "use_override" : "role";
      orderedLevels.push({ level: lvl, ref: roleBound.primary });
    }
    for (const fb of roleBound.fallbacks) {
      orderedLevels.push({ level: "role", ref: fb });
    }

    const skippedCandidates: { ref: ModelRefContract; reason: string }[] = [];
    const admitted: { level: "flow_step" | "task_override" | "use_override" | "role"; ref: ModelRefContract }[] = [];
    const seen = new Set<string>();

    for (const entry of orderedLevels) {
      const key = `${entry.ref.connection}\0${entry.ref.model}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const conn = connById.get(entry.ref.connection);
      const model = modelByKey.get(key);
      // Fail closed: missing/disabled connections or models are NEVER admitted (Finding #5).
      if (!conn || !conn.enabled) {
        skippedCandidates.push({ ref: entry.ref, reason: "connection missing or disabled" });
        continue;
      }
      if (!model || !model.enabled) {
        skippedCandidates.push({ ref: entry.ref, reason: "model missing or disabled" });
        continue;
      }
      if (allowedModels && !allowedModels.includes(refKey(entry.ref))) {
        skippedCandidates.push({ ref: entry.ref, reason: "disallowed by organization allowedModels policy" });
        continue;
      }
      if (constraints.privateOnly && !conn.private) {
        skippedCandidates.push({ ref: entry.ref, reason: "violates privateOnly constraint" });
        continue;
      }
      if (constraints.costCeilingUsd !== undefined && model.price) {
        // Estimate cost per standard 2k-token call (1.5k input + 0.5k output)
        const estUsd = (1500 * model.price.input + 500 * model.price.output) / 1_000_000;
        if (estUsd > constraints.costCeilingUsd) {
          skippedCandidates.push({ ref: entry.ref, reason: `estimated call cost $${estUsd.toFixed(6)} exceeds ceiling $${constraints.costCeilingUsd}` });
          continue;
        }
      }
      if (constraints.latencyCeilingMs !== undefined) {
        const latencyMs = observedLatencyFor(entry.ref, conn.limits.timeoutMs);
        if (latencyMs > constraints.latencyCeilingMs) {
          skippedCandidates.push({ ref: entry.ref, reason: `observed/timeout latency ${latencyMs}ms exceeds ceiling ${constraints.latencyCeilingMs}ms` });
          continue;
        }
      }
      admitted.push(entry);
    }

    const primary = admitted[0];
    return {
      roleBound,
      resolvedTaskId: task?.id ?? (releaseTaskOverrideActive ? input.taskId : undefined),
      constraints,
      result: {
        level: primary?.level ?? "role",
        ...(primary ? { primary: primary.ref } : {}),
        fallbacks: admitted.slice(1).map((e) => e.ref),
        ...(roleBound.releaseId ? { releaseId: roleBound.releaseId } : {}),
        ...(roleBound.arm ? { arm: roleBound.arm } : {}),
        constraintsApplied,
        skippedCandidates,
      },
    };
  }

  async function resolveTaskBinding(input: {
    workspace: string;
    useId: string;
    taskId?: string;
    departmentId?: string;
    groupIds?: string[];
    flowStepModel?: ModelRefContract;
    context?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>;
    liveCall?: boolean;
  }) {
    const detailed = await resolveTaskBindingDetailed(input);
    return detailed.result;
  }

  /** Live call resolver wired into `calls.ts` enforcing 4-layer precedence & task constraints (Part M.7). */
  async function resolveBindingForCall(
    workspace: string,
    useId: string,
    caller?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
    hints?: { taskId?: string; flowStepModel?: ModelRefContract },
  ): Promise<ResolvedModelBinding> {
    const detailed = await resolveTaskBindingDetailed({
      workspace,
      useId,
      ...(hints?.taskId ? { taskId: hints.taskId } : {}),
      ...(hints?.flowStepModel ? { flowStepModel: hints.flowStepModel } : {}),
      ...(caller ? { context: caller } : {}),
      liveCall: true,
    });
    const { roleBound, resolvedTaskId, constraints, result } = detailed;
    const source: ResolvedModelBinding["source"] = !result.primary
      ? "none"
      : result.level === "flow_step"
        ? "flow_step"
        : result.level === "task_override"
          ? "task_override"
          : roleBound.source;
    const constraintSkip = !result.primary
      ? result.skippedCandidates.find((s) => s.reason.includes("constraint") || s.reason.includes("ceiling"))
      : undefined;
    return {
      source,
      roleKind: roleBound.roleKind,
      followsRole: source === "role" || source === "release_role",
      ...(result.primary ? { primary: result.primary } : {}),
      fallbacks: result.fallbacks,
      ...(roleBound.reasoningEffort ? { reasoningEffort: roleBound.reasoningEffort } : {}),
      ...(result.releaseId ? { releaseId: result.releaseId } : {}),
      ...(result.arm ? { arm: result.arm } : {}),
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      ...(constraints.minConfidence !== undefined ? { minConfidence: constraints.minConfidence } : {}),
      ...(constraintSkip ? { constraintReason: constraintSkip.reason } : {}),
    };
  }

  /**
   * L.3: Invoked automatically when a live model call's primary candidate fails and a fallback succeeds.
   * Records a structure-only (`audience: "private"`, no raw prompt/output text) candidate sample under
   * the calling use's actual module so private/confidential/held text is never laundered into org_wide captures.
   */
  async function handleModelFallback(input: {
    context: ExecutionContext;
    useId: string;
    taskId?: string;
    primaryModel: ModelRefContract;
    fallbackModel: ModelRefContract;
    reason: string;
  }) {
    if (sandboxReleaseOverride.getStore()) return;
    const effectiveTaskId = input.taskId ?? input.context.taskId;
    const tasks = await repository.listTasks(input.context.workspace, input.useId);
    const matchedTask = (effectiveTaskId ? tasks.find((t) => t.id === effectiveTaskId) : undefined)
      ?? tasks.find((t) => t.overrideConnectionId === input.primaryModel.connection && t.overrideModelId === input.primaryModel.model);
    if (!matchedTask) {
      const activeRel = await repository.getActiveAiRelease(input.context.workspace);
      const relTaskOv = activeRel
        ? (effectiveTaskId && activeRel.config.taskOverrides?.[effectiveTaskId]
            ? activeRel.config.taskOverrides[effectiveTaskId]
            : Object.values(activeRel.config.taskOverrides ?? {}).find(
                (ov) => ov.useId === input.useId && ov.model.connection === input.primaryModel.connection && ov.model.model === input.primaryModel.model,
              ))
        : undefined;
      if (!relTaskOv) return;
      await recordSpecialistFallback({
        context: input.context,
        taskId: relTaskOv.taskId,
        useId: input.useId,
        specialistModel: input.primaryModel,
        fallbackModel: input.fallbackModel,
        reason: input.reason,
        audience: "private",
      });
      return;
    }
    await recordSpecialistFallback({
      context: input.context,
      taskId: matchedTask.id,
      useId: input.useId,
      specialistModel: input.primaryModel,
      fallbackModel: input.fallbackModel,
      reason: input.reason,
      audience: "private",
    });
  }

  /** L.3: Records specialist confidence/validator fallback as a candidate training sample for the next training cycle. */
  async function recordSpecialistFallback(input: {
    context: ExecutionContext;
    taskId: string;
    useId: string;
    specialistModel: ModelRefContract;
    fallbackModel: ModelRefContract;
    reason: string;
    audience?: LearningAudience;
    sourceResourceType?: string;
    sourceResourceId?: string;
    sensitivityLabels?: LearningSensitivityTag[];
    promptText?: string;
    specialistOutput?: string;
    fallbackOutput?: string;
  }) {
    if (!capturePort) return;
    const app = declaredUses.get(input.useId)?.module ?? input.useId.split(".")[0] ?? "models";
    const audience: LearningAudience = input.audience ?? "private";
    const includeContent = audience === "org_wide" && Boolean(input.promptText || input.specialistOutput || input.fallbackOutput);
    await capturePort.recordAiOutcome(input.context, {
      app,
      outcome: "edited",
      modelId: input.specialistModel.model,
      provider: input.specialistModel.connection,
      capabilityIds: ["models.task.resolve", input.useId],
      objectTypes: ["ModelTask", input.taskId],
      audience,
      ...(input.sourceResourceType ? { sourceResourceType: input.sourceResourceType } : {}),
      ...(input.sourceResourceId ? { sourceResourceId: input.sourceResourceId } : {}),
      ...(input.sensitivityLabels ? { sensitivityLabels: input.sensitivityLabels } : {}),
      ...(includeContent
        ? {
            content: {
              ...(input.promptText ? { prompt: input.promptText } : {}),
              ...(input.specialistOutput ? { draft: input.specialistOutput } : {}),
              ...(input.fallbackOutput ? { edited: input.fallbackOutput } : {}),
            },
          }
        : {}),
    }).catch(() => undefined);
  }

  // ---- Capabilities ----
  const capabilities: Capability[] = [
    // ==================== M.2: Process Catalog, Measures & Map ====================
    cap({
      ...look,
      id: "models.process.list",
      acts: [{ act: "read", resource: "models.process" }],
      description: "Lists all discovered and declared business processes in the organization's process catalog, including their steps, AI task links, and configured SLO targets.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["processes"],
        properties: { processes: { type: "array", items: { type: "object" } } },
      },
    }, async (_input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage"], "Requires models.process.manage privilege to list processes.");
      return { processes: await repository.listProcesses(context.workspace) };
    }),

    cap<{ id?: string; slug?: string }>({
      ...look,
      id: "models.process.get",
      acts: [{ act: "read", resource: "models.process" }],
      description: "Reads one business process catalog entry by id or slug, returning its source kind, steps, AI task links, and configured SLO targets.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Process catalog entry id." },
          slug: { type: "string", minLength: 1, description: "Process slug (e.g. expense-claim, contract-review)." },
        },
      },
      output: { type: "object", required: ["process"], properties: { process: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage"], "Requires models.process.manage privilege to inspect processes.");
      const found = input.id
        ? await repository.getProcess(context.workspace, input.id)
        : input.slug
          ? await repository.getProcessBySlug(context.workspace, input.slug)
          : undefined;
      if (!found) throw notFound("Process catalog entry was not found.");
      return { process: found };
    }),

    cap<{
      slug: string;
      name: string;
      sourceKind?: ProcessSourceKind;
      sourceRefId?: string;
      slo?: ProcessSlo;
      steps: ProcessStepDefinition[];
    }>({
      ...write,
      id: "models.process.register",
      acts: [{ act: "create", resource: "models.process" }],
      description: "Registers or updates a declared or discovered business process (such as an approval template, form follow-up, or flow) in the process catalog with its steps, AI tasks, and SLO targets.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["slug", "name", "steps"],
        properties: {
          slug: { type: "string", minLength: 1, maxLength: 80, pattern: "^[a-z0-9][a-z0-9_-]*$" },
          name: { type: "string", minLength: 1, maxLength: 160 },
          sourceKind: { enum: [...PROCESS_SOURCE_KINDS] },
          sourceRefId: { type: "string", maxLength: 128 },
          slo: {
            type: "object",
            additionalProperties: false,
            properties: {
              maxCycleTimeMs: { type: "integer", minimum: 1 },
              minFirstPassYield: { type: "number", minimum: 0, maximum: 1 },
              maxOverdueShare: { type: "number", minimum: 0, maximum: 1 },
              maxCostPerCaseUsd: { type: "number", minimum: 0 },
              minSatisfactionScore: { type: "number", minimum: 1, maximum: 5 },
            },
          },
          steps: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["id", "name", "app", "transitionsTo"],
              properties: {
                id: { type: "string", minLength: 1 },
                name: { type: "string", minLength: 1 },
                app: { type: "string", minLength: 1 },
                role: { type: "string" },
                aiTaskId: { type: "string" },
                avgDurationMs: { type: "number", minimum: 0 },
                avgModelCostUsd: { type: "number", minimum: 0 },
                qualityScore: { type: "number", minimum: 0, maximum: 1 },
                transitionsTo: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
      output: { type: "object", required: ["process"], properties: { process: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage"], "Requires models.process.manage privilege to register processes.");
      const existing = await repository.getProcessBySlug(context.workspace, input.slug);
      const ts = now();
      const entry: ProcessCatalogEntry = {
        id: existing?.id ?? randomUUID(),
        workspace: context.workspace,
        slug: input.slug,
        name: input.name.trim(),
        sourceKind: input.sourceKind ?? existing?.sourceKind ?? "declared",
        ...(input.sourceRefId !== undefined ? { sourceRefId: input.sourceRefId } : existing?.sourceRefId ? { sourceRefId: existing.sourceRefId } : {}),
        slo: input.slo ?? existing?.slo ?? {},
        steps: input.steps,
        ...(existing?.metricsCache ? { metricsCache: existing.metricsCache } : {}),
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };
      await repository.putProcess(entry);
      await writeAudit(context, "models.process.register", { resource: { workspace: context.workspace, type: "models.process", id: entry.id } });
      await publishEvent(context, "models.process.updated", { processId: entry.id, slug: entry.slug, action: "registered" }, entry.id);
      return { process: entry };
    }),

    cap<{ includeSimulated?: boolean; limit?: number }>({
      ...write,
      id: "models.process.discover",
      acts: [{ act: "run_once", resource: "models.process" }],
      description: "Mines workspace outbox events and audit chains grouped by correlation and causation IDs to discover cross-app business processes and upsert them into the process catalog.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeSimulated: { type: "boolean", description: "When true, also ensures M.9 simulated company processes (expense-claim, contract-review) are cataloged." },
          limit: { type: "integer", minimum: 10, maximum: 1000, description: "Maximum number of recent events/audit records to inspect." },
        },
      },
      output: {
        type: "object",
        required: ["discoveredCount", "processes"],
        properties: {
          discoveredCount: { type: "integer", minimum: 0 },
          processes: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage"], "Requires models.process.manage privilege to run process discovery.");
      const limit = input.limit ?? 500;
      const [outboxEvents, auditRecords] = await Promise.all([
        events ? events.list({ workspace: context.workspace, limit }).catch(() => []) : Promise.resolve([]),
        audit.list({ workspace: context.workspace, limit }).catch(() => []),
      ]);

      // Group chains by correlationId
      const chains = new Map<string, { app: string; capability: string; at: number }[]>();
      for (const ev of outboxEvents) {
        const cid = ev.correlationid;
        if (!cid) continue;
        const list = chains.get(cid) ?? [];
        list.push({ app: ev.module, capability: ev.type, at: Date.parse(ev.time) || now() });
        chains.set(cid, list);
      }
      for (const rec of auditRecords) {
        const cid = rec.correlationId;
        if (!cid) continue;
        const list = chains.get(cid) ?? [];
        const app = rec.capability.split(".")[0] ?? "workspace";
        list.push({ app, capability: rec.capability, at: rec.at });
        chains.set(cid, list);
      }

      // Group multi-step chains by their starting module/capability pattern
      const patterns = new Map<string, { slug: string; name: string; steps: Map<string, { app: string; next: Set<string>; durations: number[] }>; instances: { cid: string; startedAt: number; completedAt: number }[] }>();
      for (const [cid, items] of chains) {
        if (items.length < 2) continue;
        const sorted = [...items].sort((a, b) => a.at - b.at);
        const rootApp = sorted[0]!.app;
        const slug = `discovered-${rootApp}`.replace(/[^a-z0-9_-]/g, "-");
        let pat = patterns.get(slug);
        if (!pat) {
          pat = { slug, name: `${rootApp.charAt(0).toUpperCase()}${rootApp.slice(1)} Cross-App Process`, steps: new Map(), instances: [] };
          patterns.set(slug, pat);
        }
        for (let i = 0; i < sorted.length; i += 1) {
          const cur = sorted[i]!;
          const next = sorted[i + 1];
          const stepEntry = pat.steps.get(cur.capability) ?? { app: cur.app, next: new Set(), durations: [] };
          if (next) {
            stepEntry.next.add(next.capability);
            stepEntry.durations.push(Math.max(0, next.at - cur.at));
          }
          pat.steps.set(cur.capability, stepEntry);
        }
        pat.instances.push({ cid, startedAt: sorted[0]!.at, completedAt: sorted[sorted.length - 1]!.at });
      }

      const minSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const { hasMemberships, orgPool } = await loadOrgMembershipPools(context.workspace);
      const allowStepDurations = hasMemberships && orgPool.size >= minSize;

      const ts = now();
      let discoveredCount = 0;
      for (const pat of patterns.values()) {
        const existing = await repository.getProcessBySlug(context.workspace, pat.slug);
        const steps: ProcessStepDefinition[] = [...pat.steps.entries()].map(([capId, info]) => ({
          id: capId,
          name: capId,
          app: info.app,
          ...(allowStepDurations
            ? { avgDurationMs: info.durations.length ? Math.round(info.durations.reduce((a, b) => a + b, 0) / info.durations.length) : 0 }
            : {}),
          transitionsTo: [...info.next],
        }));
        const entry: ProcessCatalogEntry = {
          id: existing?.id ?? randomUUID(),
          workspace: context.workspace,
          slug: pat.slug,
          name: existing?.name ?? pat.name,
          sourceKind: existing?.sourceKind ?? "discovered",
          slo: existing?.slo ?? {},
          steps,
          createdAt: existing?.createdAt ?? ts,
          updatedAt: ts,
        };
        await repository.putProcess(entry);
        discoveredCount += 1;
        await publishEvent(context, "models.process.updated", { processId: entry.id, slug: entry.slug, action: "discovered" }, entry.id);
      }

      if (input.includeSimulated) {
        for (const appr of SIMULATED_COMPANY.approvals) {
          const existing = await repository.getProcessBySlug(context.workspace, appr.slug);
          if (existing) continue;
          const steps: ProcessStepDefinition[] = appr.steps.map((s, idx) => ({
            id: s.id,
            name: s.label.en,
            app: "approvals",
            role: s.roleId,
            ...(s.id === "pre_review" || s.id === "routing" || s.id === "extract" ? { aiTaskId: `${appr.slug}:${s.id}` } : {}),
            avgDurationMs: s.slaHours * 300_000,
            transitionsTo: idx + 1 < appr.steps.length ? [appr.steps[idx + 1]!.id] : [],
          }));
          const entry: ProcessCatalogEntry = {
            id: randomUUID(),
            workspace: context.workspace,
            slug: appr.slug,
            name: appr.name.en,
            sourceKind: "declared",
            sourceRefId: appr.id,
            slo: { maxCycleTimeMs: 48 * 3_600_000, minFirstPassYield: 0.85, maxOverdueShare: 0.1 },
            steps,
            createdAt: ts,
            updatedAt: ts,
          };
          await repository.putProcess(entry);
          discoveredCount += 1;
          await publishEvent(context, "models.process.updated", { processId: entry.id, slug: entry.slug, action: "discovered" }, entry.id);
        }
      }

      return { discoveredCount, processes: await repository.listProcesses(context.workspace) };
    }),

    cap<{ processId?: string; slug?: string; slo: ProcessSlo }>({
      ...writeIdemp,
      id: "models.process.slo.set",
      acts: [{ act: "set_policy", resource: "models.process" }],
      description: "Sets outcome measure SLO targets (cycle time, first-pass yield, overdue share, cost per case, satisfaction) on a process catalog entry.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["slo"],
        properties: {
          processId: { type: "string", minLength: 1 },
          slug: { type: "string", minLength: 1 },
          slo: {
            type: "object",
            additionalProperties: false,
            properties: {
              maxCycleTimeMs: { type: "integer", minimum: 1 },
              minFirstPassYield: { type: "number", minimum: 0, maximum: 1 },
              maxOverdueShare: { type: "number", minimum: 0, maximum: 1 },
              maxCostPerCaseUsd: { type: "number", minimum: 0 },
              minSatisfactionScore: { type: "number", minimum: 1, maximum: 5 },
            },
          },
        },
      },
      output: { type: "object", required: ["process"], properties: { process: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage"], "Requires models.process.manage privilege to configure process SLOs.");
      const found = input.processId
        ? await repository.getProcess(context.workspace, input.processId)
        : input.slug
          ? await repository.getProcessBySlug(context.workspace, input.slug)
          : undefined;
      if (!found) throw notFound("Process catalog entry was not found.");
      const updated: ProcessCatalogEntry = { ...found, slo: input.slo, updatedAt: now() };
      await repository.putProcess(updated);
      await writeAudit(context, "models.process.slo.set", { resource: { workspace: context.workspace, type: "models.process", id: updated.id } });
      await publishEvent(context, "models.process.updated", { processId: updated.id, slug: updated.slug, action: "slo_updated" }, updated.id);
      return { process: updated };
    }),

    cap<{
      processId?: string;
      slug?: string;
      correlationId: string;
      departmentId?: string;
      startedAt?: number;
      completedAt?: number;
      dueAt?: number;
      reworkCount?: number;
      modelCostUsd?: number;
      satisfactionScore?: number;
      outcome: ProcessOutcome;
      stepDurationsMs?: Record<string, number>;
    }>({
      ...write,
      id: "models.process.instance.record",
      acts: [{ act: "create", resource: "models.process" }],
      description: "Records a business process instance execution with timing, rework count, model spend, step durations, satisfaction rating, and outcome for M.2 process measures and M.5 rollout guardrails.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["correlationId", "outcome"],
        properties: {
          processId: { type: "string", minLength: 1 },
          slug: { type: "string", minLength: 1 },
          correlationId: { type: "string", minLength: 1, maxLength: 128 },
          departmentId: { type: "string", maxLength: 128 },
          startedAt: { type: "integer" },
          completedAt: { type: "integer" },
          dueAt: { type: "integer" },
          reworkCount: { type: "integer", minimum: 0 },
          modelCostUsd: { type: "number", minimum: 0 },
          satisfactionScore: { type: "number", minimum: 1, maximum: 5 },
          outcome: { enum: [...PROCESS_OUTCOMES] },
          stepDurationsMs: { type: "object", additionalProperties: { type: "number", minimum: 0 } },
        },
      },
      output: { type: "object", required: ["instance"], properties: { instance: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.release.promote"], "Requires models.process.manage privilege to record process instances.");
      const proc = input.processId
        ? await repository.getProcess(context.workspace, input.processId)
        : input.slug
          ? await repository.getProcessBySlug(context.workspace, input.slug)
          : undefined;
      if (!proc) throw notFound("Target process catalog entry was not found.");
      const ts = now();
      const instance: ProcessInstanceRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        correlationId: input.correlationId,
        processId: proc.id,
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
        participantCount: 1,
        startedAt: input.startedAt ?? ts,
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : input.outcome !== "running" ? { completedAt: ts } : {}),
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
        reworkCount: input.reworkCount ?? (input.outcome === "reworked" ? 1 : 0),
        modelCostUsd: input.modelCostUsd ?? 0,
        ...(input.satisfactionScore !== undefined ? { satisfactionScore: input.satisfactionScore } : {}),
        outcome: input.outcome,
        ...(input.stepDurationsMs ? { stepDurationsMs: input.stepDurationsMs } : {}),
      };
      await repository.addProcessInstance(instance);
      return { instance };
    }),

    cap<{ processId?: string; slug?: string; departmentId?: string; from?: number; to?: number; byDepartment?: boolean }>({
      ...look,
      id: "models.process.metrics",
      acts: [{ act: "read", resource: "models.process" }],
      description: "Computes the six M.2 process outcome measures (cycle time, first-pass yield, overdue share, cases per person per week, cost per case, and satisfaction) with Part S.1 minimum group size and complementary suppression.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          processId: { type: "string", minLength: 1 },
          slug: { type: "string", minLength: 1 },
          departmentId: { type: "string", minLength: 1 },
          from: { type: "integer" },
          to: { type: "integer" },
          byDepartment: { type: "boolean" },
        },
      },
      output: {
        type: "object",
        required: ["processId", "slug", "name", "headcount", "suppressed", "minimumGroupSize"],
        properties: {
          processId: { type: "string" },
          slug: { type: "string" },
          name: { type: "string" },
          departmentId: { type: "string" },
          slo: { type: "object" },
          headcount: { type: "integer" },
          suppressed: { type: "boolean" },
          minimumGroupSize: { type: "integer" },
          message: { type: "string" },
          metrics: { type: "object" },
          sloBreaches: { type: "array", items: { type: "string" } },
          byDepartment: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage"], "Requires models.process.manage privilege to read process metrics.");
      const proc = input.processId
        ? await repository.getProcess(context.workspace, input.processId)
        : input.slug
          ? await repository.getProcessBySlug(context.workspace, input.slug)
          : undefined;
      if (!proc) throw notFound("Process catalog entry was not found.");
      return computeGatedProcessMetrics(context.workspace, proc, input);
    }),

    cap<{ processId?: string; slug?: string; departmentId?: string }>({
      ...look,
      id: "models.process.map",
      acts: [{ act: "read", resource: "models.process" }],
      description: "Builds the visual Process Map (M.2) for a process showing step nodes, directed transitions, the slowest bottleneck step, and where AI tasks participate with call volume, cost, and quality, enforcing Part S.1 minimum group size.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          processId: { type: "string", minLength: 1 },
          slug: { type: "string", minLength: 1 },
          departmentId: { type: "string", minLength: 1 },
        },
      },
      output: {
        type: "object",
        required: ["process", "suppressed", "minimumGroupSize", "headcount"],
        properties: {
          process: { type: "object" },
          suppressed: { type: "boolean" },
          minimumGroupSize: { type: "integer" },
          headcount: { type: "integer" },
          message: { type: "string" },
          nodes: { type: "array", items: { type: "object" } },
          edges: { type: "array", items: { type: "object" } },
          slowestStep: { type: "object" },
          aiTasks: { type: "array", items: { type: "object" } },
          metrics: { type: "object" },
          stageBreakdown: { type: "object" },
          gradedOutcomes: { type: "object" },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage"], "Requires models.process.manage privilege to read process maps.");
      const proc = input.processId
        ? await repository.getProcess(context.workspace, input.processId)
        : input.slug
          ? await repository.getProcessBySlug(context.workspace, input.slug)
          : undefined;
      if (!proc) throw notFound("Process catalog entry was not found.");

      const gated = await computeGatedProcessMetrics(context.workspace, proc, {
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
      });
      if (gated.suppressed) {
        return {
          process: { id: proc.id, slug: proc.slug, name: proc.name, sourceKind: proc.sourceKind, slo: proc.slo },
          suppressed: true,
          minimumGroupSize: gated.minimumGroupSize,
          headcount: gated.headcount,
          message: gated.message,
        };
      }

      const [allInstances, allTraces, taskList, allDepts] = await Promise.all([
        repository.listProcessInstances(context.workspace, {
          processId: proc.id,
          limit: 2000,
        }),
        repository.listCallTraces(context.workspace, {
          processId: proc.id,
          limit: 2000,
        }),
        repository.listTasks(context.workspace),
        memberships?.listDepartments ? memberships.listDepartments(context.workspace) : Promise.resolve([]),
      ]);
      const scopeIds = input.departmentId ? departmentSubtreeIds(allDepts, input.departmentId) : undefined;
      const instances = scopeIds
        ? allInstances.filter((inst) => inst.departmentId !== undefined && scopeIds.has(inst.departmentId))
        : allInstances;
      const traces = scopeIds
        ? allTraces.filter((tr) => tr.departmentId !== undefined && scopeIds.has(tr.departmentId))
        : allTraces;

      const taskById = new Map(taskList.map((t) => [t.id, t]));
      const stepDurations = new Map<string, number[]>();
      for (const inst of instances) {
        for (const [stepId, dur] of Object.entries(inst.stepDurationsMs ?? {})) {
          const arr = stepDurations.get(stepId) ?? [];
          arr.push(dur);
          stepDurations.set(stepId, arr);
        }
      }

      const nodes = proc.steps.map((step) => {
        const durs = stepDurations.get(step.id) ?? [];
        const avgDurationMs = durs.length > 0
          ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length)
          : (step.avgDurationMs ?? 0);
        const stepTraces = traces.filter((tr) => tr.stepName === step.id || (step.aiTaskId && tr.taskId === step.aiTaskId));
        const aiCalls = stepTraces.length;
        const aiCostUsd = Math.round(stepTraces.reduce((s, tr) => s + tr.costUsd, 0) * 1_000_000) / 1_000_000;
        const avgAiCostUsd = aiCalls > 0 ? Math.round((aiCostUsd / aiCalls) * 1_000_000) / 1_000_000 : (step.avgModelCostUsd ?? 0);
        const doneCount = stepTraces.filter((tr) => tr.status === "done" || tr.status === "fallback_done").length;
        const qualityScore = aiCalls > 0 ? Math.round((doneCount / aiCalls) * 10000) / 10000 : (step.qualityScore ?? (step.aiTaskId ? 0.95 : undefined));
        const taskCard = step.aiTaskId ? taskById.get(step.aiTaskId) : undefined;
        return {
          id: step.id,
          name: step.name,
          app: step.app,
          ...(step.role ? { role: step.role } : {}),
          avgDurationMs,
          sampleCount: durs.length || instances.length,
          hasAi: Boolean(step.aiTaskId || aiCalls > 0),
          ...(step.aiTaskId ? { aiTaskId: step.aiTaskId, aiTaskName: taskCard?.name ?? step.aiTaskId } : {}),
          aiCalls,
          aiCostUsd,
          avgAiCostUsd,
          ...(qualityScore !== undefined ? { qualityScore } : {}),
          isSlowest: false,
        };
      });

      let slowestIdx = -1;
      let maxDur = -1;
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i]!.avgDurationMs > maxDur) {
          maxDur = nodes[i]!.avgDurationMs;
          slowestIdx = i;
        }
      }
      if (slowestIdx >= 0) nodes[slowestIdx]!.isSlowest = true;
      const slowestStep = slowestIdx >= 0 ? nodes[slowestIdx]! : undefined;

      const edges: { from: string; to: string; count: number }[] = [];
      for (const step of proc.steps) {
        for (const nextId of step.transitionsTo) {
          edges.push({ from: step.id, to: nextId, count: Math.max(1, instances.length) });
        }
      }

      const aiTasks = nodes
        .filter((n) => n.hasAi)
        .map((n) => ({
          stepId: n.id,
          stepName: n.name,
          taskId: n.aiTaskId ?? `${proc.slug}:${n.id}`,
          taskName: n.aiTaskName ?? n.name,
          calls: n.aiCalls,
          totalCostUsd: n.aiCostUsd,
          avgCostUsd: n.avgAiCostUsd,
          qualityScore: n.qualityScore ?? 0.95,
        }));

      const metricsPort = stageMetrics?.();
      const [stageBreakdown, gradedOutcomes] = metricsPort
        ? await Promise.all([
            metricsPort.summarizeStages(context, {
              processId: proc.slug,
              ...(input.departmentId ? { departmentId: input.departmentId } : {}),
            }).catch(() => undefined),
            metricsPort.summarizeGradedOutcomes(context, {
              processId: proc.slug,
              ...(input.departmentId ? { departmentId: input.departmentId } : {}),
            }).catch(() => undefined),
          ])
        : [undefined, undefined];

      return {
        process: proc,
        suppressed: false,
        minimumGroupSize: gated.minimumGroupSize,
        headcount: gated.headcount,
        nodes,
        edges,
        ...(slowestStep ? { slowestStep } : {}),
        aiTasks,
        metrics: gated.metrics,
        ...(stageBreakdown ? { stageBreakdown } : {}),
        ...(gradedOutcomes ? { gradedOutcomes } : {}),
      };
    }),

    // ==================== M.3, M.4, M.5: AI Configuration Releases, Replay & Rollouts ====================
    cap<{ status?: AiReleaseStatus }>({
      ...look,
      id: "models.release.list",
      acts: [{ act: "read", resource: "models.release" }],
      description: "Lists AI configuration releases for the organization (including their version number, status, latest replay score summary, and active rollouts).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: { status: { enum: [...AI_RELEASE_STATUSES] } },
      },
      output: {
        type: "object",
        required: ["releases", "replays", "rollouts"],
        properties: {
          releases: { type: "array", items: { type: "object" } },
          replays: { type: "array", items: { type: "object" } },
          rollouts: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.learning.manage", "models.budget.manage"], "Requires AI release privileges to list releases.");
      const [releases, replays, rollouts] = await Promise.all([
        repository.listAiReleases(context.workspace, input.status),
        repository.listReplays(context.workspace),
        repository.listReleaseRollouts(context.workspace),
      ]);
      return { releases, replays, rollouts };
    }),

    cap<{ id: string }>({
      ...look,
      id: "models.release.get",
      acts: [{ act: "read", resource: "models.release" }],
      description: "Reads one AI configuration release by id, along with all its sandbox replays and department or A/B rollouts.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: {
        type: "object",
        required: ["release", "replays", "rollouts"],
        properties: {
          release: { type: "object" },
          replays: { type: "array", items: { type: "object" } },
          rollouts: { type: "array", items: { type: "object" } },
        },
      },
    }, async ({ id }, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.learning.manage", "models.budget.manage"], "Requires AI release privileges to inspect a release.");
      const release = await repository.getAiRelease(context.workspace, id);
      if (!release) throw notFound(`AI release "${id}" was not found.`);
      const [replays, rollouts] = await Promise.all([
        repository.listReplays(context.workspace, id),
        repository.listReleaseRollouts(context.workspace, { releaseId: id }),
      ]);
      return { release, replays, rollouts };
    }),

    cap<{ baselineId: string; candidateId: string }>({
      ...look,
      id: "models.release.diff",
      acts: [{ act: "read", resource: "models.release" }],
      description: "Computes a structural section-by-section difference between two AI configuration releases (roles, use overrides, task overrides, skills, prompts, secretary rules, pending-change and attention policies).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["baselineId", "candidateId"],
        properties: {
          baselineId: { type: "string", minLength: 1 },
          candidateId: { type: "string", minLength: 1 },
        },
      },
      output: {
        type: "object",
        required: ["baselineId", "candidateId", "changes"],
        properties: {
          baselineId: { type: "string" },
          candidateId: { type: "string" },
          changes: { type: "array", items: { type: "object" } },
        },
      },
    }, async ({ baselineId, candidateId }, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.learning.manage", "models.budget.manage"], "Requires AI release privileges to diff releases.");
      const [base, cand] = await Promise.all([
        repository.getAiRelease(context.workspace, baselineId),
        repository.getAiRelease(context.workspace, candidateId),
      ]);
      if (!base) throw notFound(`Baseline AI release "${baselineId}" was not found.`);
      if (!cand) throw notFound(`Candidate AI release "${candidateId}" was not found.`);
      return {
        baselineId,
        candidateId,
        changes: diffReleaseConfigs(base.config, cand.config),
      };
    }),

    cap<{
      name: string;
      description?: string;
      parentReleaseId?: string;
      changes?: Partial<AiReleaseConfigSnapshot>;
    }>({
      ...write,
      id: "models.release.propose",
      acts: [{ act: "create", resource: "models.release" }],
      description: "Proposes a new draft AI configuration release capturing the organization's whole AI configuration (Part R roles, use/task overrides, skills, prompts, secretary rules, pending-change policy, attention policy, software version) with proposed changes applied.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: "string", maxLength: 1000 },
          parentReleaseId: { type: "string", minLength: 1 },
          changes: {
            type: "object",
            properties: {
              roles: { type: "object" },
              useOverrides: { type: "object" },
              taskOverrides: { type: "object" },
              skills: { type: "object" },
              prompts: { type: "object" },
              secretaryRules: { type: "object" },
              pendingChangePolicy: { type: "object" },
              attentionPolicy: { type: "object" },
              softwareVersion: { type: "string" },
            },
          },
        },
      },
      output: { type: "object", required: ["release"], properties: { release: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.budget.manage"], "Requires models.release.promote privilege to propose an AI release.");
      const active = input.parentReleaseId
        ? await repository.getAiRelease(context.workspace, input.parentReleaseId)
        : await repository.getActiveAiRelease(context.workspace);
      if (input.parentReleaseId && !active) {
        throw notFound(`Parent release "${input.parentReleaseId}" was not found.`);
      }
      const baseConfig = active ? structuredClone(active.config) : await captureCurrentConfig(context.workspace);
      const patch = input.changes ?? {};
      const merged: AiReleaseConfigSnapshot = {
        roles: { ...baseConfig.roles, ...(patch.roles ?? {}) },
        useOverrides: { ...baseConfig.useOverrides, ...(patch.useOverrides ?? {}) },
        taskOverrides: { ...baseConfig.taskOverrides, ...(patch.taskOverrides ?? {}) },
        skills: { ...baseConfig.skills, ...(patch.skills ?? {}) },
        prompts: { ...baseConfig.prompts, ...(patch.prompts ?? {}) },
        secretaryRules: { ...baseConfig.secretaryRules, ...(patch.secretaryRules ?? {}) },
        pendingChangePolicy: { ...baseConfig.pendingChangePolicy, ...(patch.pendingChangePolicy ?? {}) },
        attentionPolicy: { ...baseConfig.attentionPolicy, ...(patch.attentionPolicy ?? {}) },
        softwareVersion: patch.softwareVersion ?? baseConfig.softwareVersion,
      };
      // Validate every role, use override, and task override before persisting draft release (Finding #3).
      await validateReleaseConfig(context.workspace, merged);
      let release!: AiReleaseRecord;
      await repository.atomically(async (store) => {
        const versionNumber = await store.nextAiReleaseVersion(context.workspace);
        release = {
          id: randomUUID(),
          workspace: context.workspace,
          versionNumber,
          name: input.name.trim(),
          description: input.description?.trim() ?? "",
          status: "draft",
          config: merged,
          ...(active ? { parentReleaseId: active.id } : {}),
          createdBy: context.actor.id,
          createdAt: now(),
        };
        await store.putAiRelease(release);
      });
      await writeAudit(context, "models.release.propose", { resource: { workspace: context.workspace, type: "models.release", id: release.id } });
      await publishEvent(context, "models.release.proposed", {
        releaseId: release.id,
        versionNumber: release.versionNumber,
        name: release.name,
        ...(release.parentReleaseId ? { parentReleaseId: release.parentReleaseId } : {}),
      }, release.id);
      return { release };
    }),

    cap<{
      releaseId: string;
      baselineReleaseId?: string;
      processSlugs?: string[];
      maxCapturedCases?: number;
      includeSimulated?: boolean;
      tolerance?: Partial<ReplayTolerance>;
      previewOnly?: boolean;
      simulatedOutputs?: Record<string, { baseline?: string; candidate?: string }>;
    }>({
      ...write,
      id: "models.release.replay",
      acts: [{ act: "run_once", resource: "models.release" }],
      description: "Runs or previews an isolated sandbox replay (M.4) comparing a candidate AI release against baseline on de-identified real captures (only from departments with content capture ON) and M.9 simulated company cases, replacing every side-effect capability with a recording stub and refusing promotion on regressions past tolerance.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["releaseId"],
        properties: {
          releaseId: { type: "string", minLength: 1 },
          baselineReleaseId: { type: "string", minLength: 1 },
          processSlugs: { type: "array", items: { type: "string" } },
          maxCapturedCases: { type: "integer", minimum: 0, maximum: 500 },
          includeSimulated: { type: "boolean" },
          previewOnly: { type: "boolean", description: "When true, computes and returns the replay budget estimate without executing model calls." },
          tolerance: {
            type: "object",
            additionalProperties: false,
            properties: {
              maxAccuracyDrop: { type: "number", minimum: 0, maximum: 1 },
              maxRubricDrop: { type: "number", minimum: 0, maximum: 1 },
              maxOutcomeDrop: { type: "number", minimum: 0, maximum: 1 },
              minPairwiseWinOrTieRate: { type: "number", minimum: 0, maximum: 1 },
            },
          },
          simulatedOutputs: {
            type: "object",
            description: "Optional deterministic case outputs for offline or unit sandbox tests.",
            additionalProperties: {
              type: "object",
              properties: { baseline: { type: "string" }, candidate: { type: "string" } },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["budgetEstimateUsd", "caseCount"],
        properties: {
          preview: { type: "boolean" },
          budgetEstimateUsd: { type: "number" },
          replayBudgetLimitUsd: { type: "number" },
          replayBudgetSpentUsd: { type: "number" },
          replayBudgetRemainingUsd: { type: "number" },
          wouldExceedReplayBudget: { type: "boolean" },
          caseCount: { type: "integer" },
          capturedCasesCount: { type: "integer" },
          simulatedCasesCount: { type: "integer" },
          feedbackEvalCasesCount: { type: "integer" },
          feedbackEvalRegressions: { type: "array", items: { type: "object" } },
          tolerance: { type: "object" },
          replay: { type: "object" },
          release: { type: "object" },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.learning.manage"], "Requires AI release privileges to run sandbox replay.");
      const candidate = await repository.getAiRelease(context.workspace, input.releaseId);
      if (!candidate) throw notFound(`Candidate AI release "${input.releaseId}" was not found.`);
      if (!input.previewOnly && (candidate.status === "active" || candidate.status === "rolling_out" || candidate.status === "superseded")) {
        throw precondition(`Release "${candidate.name}" cannot be re-replayed in live/terminal status "${candidate.status}". Propose a new release to test further changes.`);
      }
      await validateReleaseConfig(context.workspace, candidate.config);

      const baseline = input.baselineReleaseId
        ? await repository.getAiRelease(context.workspace, input.baselineReleaseId)
        : candidate.parentReleaseId
          ? await repository.getAiRelease(context.workspace, candidate.parentReleaseId)
          : await repository.getActiveAiRelease(context.workspace);
      const baselineConfig = baseline ? baseline.config : await captureCurrentConfig(context.workspace);

      const tolerance: ReplayTolerance = {
        maxAccuracyDrop: input.tolerance?.maxAccuracyDrop ?? DEFAULT_REPLAY_TOLERANCE.maxAccuracyDrop,
        maxRubricDrop: input.tolerance?.maxRubricDrop ?? DEFAULT_REPLAY_TOLERANCE.maxRubricDrop,
        maxOutcomeDrop: input.tolerance?.maxOutcomeDrop ?? DEFAULT_REPLAY_TOLERANCE.maxOutcomeDrop,
        minPairwiseWinOrTieRate: input.tolerance?.minPairwiseWinOrTieRate ?? DEFAULT_REPLAY_TOLERANCE.minPairwiseWinOrTieRate,
      };

      // Full BP54 governance exclusion pipeline (erased users, opt-outs, org_wide audience, BP21 holds,
      // live source/citation deletion, BP30 sensitivity labels, and layered org->dept->app contentCapture — Finding #2).
      const maxEligibleCaptured = input.maxCapturedCases ?? 100;
      const fetchBatchLimit = Math.min(5000, Math.max(1000, maxEligibleCaptured * 5));
      const [policies, optOuts, erasedIds, holds, deidCtx, allDepts, captures] = await Promise.all([
        learningRepository.listPolicies(context.workspace),
        learningRepository.listOptOuts(context.workspace),
        learningRepository.erasedUserIds(context.workspace),
        // Fail closed on BP21 legal holds: never swallow hold lookup errors.
        retention ? retention.listHolds(context, { state: "active" }) : Promise.resolve([]),
        loadDeidContext(context.workspace),
        memberships?.listDepartments ? memberships.listDepartments(context.workspace) : Promise.resolve([]),
        learningRepository.listCaptures(context.workspace, { captureMode: "content", limit: fetchBatchLimit }),
      ]);
      const erasedSet = new Set(erasedIds);
      const optOutMap = new Map(optOuts.map((o) => [o.userId, o]));
      const slugFilter = input.processSlugs?.length ? new Set(input.processSlugs) : undefined;

      const deletedCache = new Map<string, boolean>();
      const ancestorsCache = new Map<string, string[]>();
      const labelsCache = new Map<string, LearningSensitivityTag[]>();

      const checkDeleted = async (resourceType: string, resourceId: string): Promise<boolean> => {
        if (!governance) return false;
        const key = `${resourceType}:${resourceId}`;
        const cached = deletedCache.get(key);
        if (cached !== undefined) return cached;
        const deleted = await governance.isSourceDeleted(context.workspace, resourceType, resourceId);
        deletedCache.set(key, deleted);
        return deleted;
      };
      const resolveAncestors = async (resourceType: string | undefined, resourceId: string | undefined): Promise<string[]> => {
        if (!resourceId) return [];
        if ((resourceType === "drive.file" || resourceType === "file") && governance?.fileAncestors) {
          const cached = ancestorsCache.get(resourceId);
          if (cached) return cached;
          const chain = await governance.fileAncestors(context.workspace, resourceId);
          ancestorsCache.set(resourceId, chain);
          return chain;
        }
        return [resourceId];
      };
      const checkDriveLabels = async (fileId: string): Promise<LearningSensitivityTag[]> => {
        if (!governance) return [];
        const cached = labelsCache.get(fileId);
        if (cached) return cached;
        const tags = await governance.fileSensitivityLabels(context.workspace, fileId);
        labelsCache.set(fileId, tags);
        return tags;
      };
      const matchesHold = async (sourceApp: string, userId: string | undefined, resourceType: string | undefined, resourceId: string | undefined): Promise<boolean> => {
        if (!holds.length) return false;
        const mappedApp = retentionAppForResource(resourceType);
        const resourceChain = await resolveAncestors(resourceType, resourceId);
        return holds.some((hold) => {
          const appMatches = hold.app === "all" || hold.app === sourceApp || (mappedApp !== undefined && hold.app === mappedApp);
          const hasUsers = Boolean(hold.targetUsers?.length);
          const hasResources = Boolean(hold.targetResources?.length);
          if (hasResources && resourceChain.some((id) => hold.targetResources!.includes(id))) {
            if (appMatches || mappedApp === undefined) return true;
          }
          if (!appMatches) return false;
          if (!hasUsers && !hasResources) return true;
          if (hasUsers && userId && hold.targetUsers!.includes(userId)) return true;
          return false;
        });
      };
      const isResourceBlocked = async (
        sourceApp: string,
        userId: string | undefined,
        resourceType: string | undefined,
        resourceId: string | undefined,
      ): Promise<boolean> => {
        if (resourceType && resourceId && (await checkDeleted(resourceType, resourceId))) return true;
        if (await matchesHold(sourceApp, userId, resourceType, resourceId)) return true;
        if (resourceId && (resourceType === "drive.file" || resourceType === "file")) {
          const liveLabels = await checkDriveLabels(resourceId);
          if (liveLabels.some(isRestrictedLabel)) return true;
        }
        return false;
      };

      interface ReplayCaseItem {
        id: string;
        source: "captured" | "simulated";
        processSlug: string;
        taskKey: string;
        useId: string;
        departmentId?: string;
        caseTimestamp: number;
        prompt: string;
        expected: { route: string; decision: string; amountUsd?: number; requiredTokens: string[]; writingRubricKeywords: string[] };
      }

      const cases: ReplayCaseItem[] = [];
      let capturedCasesCount = 0;
      for (const capItem of captures) {
        if (capturedCasesCount >= maxEligibleCaptured) break;
        if (capItem.deletedSinceCapture || !capItem.content) continue;
        // Strictly org_wide audience only — never replay private or group-restricted captures!
        if (capItem.audience !== "org_wide") continue;
        // Exclude erased users & opted-out users!
        const opt = optOutMap.get(capItem.userId);
        if (erasedSet.has(capItem.userId) || opt?.structureOptOut || opt?.contentOptOut) continue;
        // True layered org -> dept chain (root..leaf) -> app contentCapture resolution!
        const deptChain = departmentAncestorChain(allDepts, capItem.departmentId);
        if (!resolveLayeredCapturePolicy(policies, deptChain, capItem.app).contentCapture) continue;
        // Exclude restricted sensitivity labels on capture!
        if (capItem.sensitivityLabels.some(isRestrictedLabel)) continue;
        // Fail closed on BP21 holds, live deletions, and BP30 sensitivity labels on source + cited resources!
        if (await isResourceBlocked(capItem.app, capItem.userId, capItem.sourceResourceType, capItem.sourceResourceId)) continue;
        let citationBlocked = false;
        for (const citation of capItem.content.citations ?? []) {
          if (await isResourceBlocked(capItem.app, capItem.userId, citation.resourceType, citation.resourceId)) {
            citationBlocked = true;
            break;
          }
        }
        if (citationBlocked) continue;

        const processSlug = capItem.objectTypes.find((t) => t.startsWith("process:"))?.slice("process:".length)
          ?? (capItem.app === "approvals" ? "expense-claim" : `${capItem.app}-workflow`);
        if (slugFilter && !slugFilter.has(processSlug)) continue;
        const rawPrompt = capItem.content.prompt ?? capItem.content.question ?? capItem.content.draft ?? `Process ${processSlug} case`;
        const deidPrompt = deidentifyText(rawPrompt, deidCtx).value;
        const rawTarget = capItem.content.edited ?? capItem.content.answer ?? capItem.content.draft ?? "route=manager_approve decision=approve";
        const deidTarget = deidentifyText(rawTarget, deidCtx).value;
        const routeMatch = /route=([a-z0-9_-]+)/i.exec(deidTarget)?.[1] ?? "manager_approve";
        const decisionMatch = /decision=([a-z0-9_-]+)/i.exec(deidTarget)?.[1] ?? "approve";
        cases.push({
          id: `cap:${capItem.id}`,
          source: "captured",
          processSlug,
          taskKey: `${processSlug}.pre_review`,
          useId: "copilot.chat",
          ...(capItem.departmentId ? { departmentId: capItem.departmentId } : {}),
          caseTimestamp: capItem.createdAt,
          prompt: deidPrompt,
          expected: {
            route: routeMatch,
            decision: decisionMatch,
            requiredTokens: [routeMatch, decisionMatch],
            writingRubricKeywords: [routeMatch],
          },
        });
        capturedCasesCount += 1;
      }

      let simulatedCasesCount = 0;
      if (input.includeSimulated !== false) {
        const simCases: readonly SimulatedReplayCase[] = SIMULATED_COMPANY.replayCases;
        for (const sc of simCases) {
          if (slugFilter && !slugFilter.has(sc.processSlug)) continue;
          cases.push({
            id: sc.id,
            source: "simulated",
            processSlug: sc.processSlug,
            taskKey: sc.taskKind,
            useId: sc.useId,
            caseTimestamp: sc.caseTimestamp ? Date.parse(sc.caseTimestamp) : Date.parse("2026-09-30T12:00:00Z"),
            prompt: sc.snapshot.prompt.en,
            expected: {
              route: sc.expected.route,
              decision: sc.expected.decision,
              ...(sc.expected.amountUsd !== undefined ? { amountUsd: sc.expected.amountUsd } : {}),
              requiredTokens: sc.expected.requiredTokens,
              writingRubricKeywords: sc.expected.writingRubricKeywords,
            },
          });
          simulatedCasesCount += 1;
        }
      }

      // BP69 X.4: Include accepted user-feedback evaluation cases as mandatory non-regression checks.
      // Finding #6: ALWAYS de-identify user feedback notes, expected guidance, and snapshots before sending to models!
      const acceptedFeedbackCases = await options.aiFeedback?.()?.listAcceptedEvalCases(context.workspace, {
        ...(input.processSlugs?.length ? { processSlugs: input.processSlugs } : {}),
        limit: 100,
      }).catch(() => []) ?? [];
      const feedbackEvalCaseIds = new Set<string>();
      for (const fc of acceptedFeedbackCases) {
        const caseId = `feedback:${fc.evalCaseId ?? fc.feedbackId}`;
        feedbackEvalCaseIds.add(caseId);
        const safeNote = deidentifyText(fc.note ?? "", deidCtx).value.trim();
        const safeGuidance = deidentifyText((fc.expectedGuidance ?? fc.note ?? "").trim(), deidCtx).value.trim();
        const safeSnapshot = fc.outputSnapshot?.text ? deidentifyText(fc.outputSnapshot.text, deidCtx).value.trim() : undefined;
        const routeToken = safeGuidance || "accurate";
        const procSlug = fc.processId ?? fc.outputKind;
        cases.push({
          id: caseId,
          source: "captured",
          processSlug: procSlug,
          taskKey: fc.taskId ?? fc.useId ?? fc.outputKind,
          useId: (fc.useId && declaredUses.has(fc.useId))
            ? fc.useId
            : (declaredUses.has("copilot.chat") ? "copilot.chat" : (fc.useId ?? "copilot.chat")),
          caseTimestamp: fc.createdAt,
          prompt: safeSnapshot
            ? `Verify accepted feedback case (${fc.outputKind}): ${safeSnapshot}. Reported issue: ${safeNote}`
            : `Verify accepted feedback case (${fc.outputKind}, ${fc.taskId ?? fc.skillId ?? fc.outputId}): ${safeNote}`,
          expected: {
            route: routeToken,
            decision: "accurate",
            requiredTokens: safeGuidance ? [safeGuidance] : [],
            writingRubricKeywords: safeGuidance ? [safeGuidance] : [],
          },
        });
      }
      const feedbackEvalCasesCount = acceptedFeedbackCases.length;

      // Compute dedicated `"replay"` budget status & estimate before starting replay (M.4: shown before a replay starts and enforced).
      const estCostPerCaseUsd = 0.002;
      const budgetEstimateUsd = Math.round(cases.length * 2 * estCostPerCaseUsd * 1_000_000) / 1_000_000;
      const replayBudgetLimitUsd = await configuration.value<number>(policyKeys.replayLimit, placesOf(context.workspace)).catch(() => undefined);
      const replaySpentMicros = await modelsRepository.spent(context.workspace, monthStart(now()), undefined, "replay");
      const replayBudgetSpentUsd = Math.round((replaySpentMicros / 1_000_000) * 1_000_000) / 1_000_000;
      const replayBudgetRemainingUsd = replayBudgetLimitUsd !== undefined
        ? Math.max(0, Math.round((replayBudgetLimitUsd - replayBudgetSpentUsd) * 1_000_000) / 1_000_000)
        : undefined;
      const wouldExceedReplayBudget = replayBudgetLimitUsd !== undefined
        && (replayBudgetSpentUsd >= replayBudgetLimitUsd || replayBudgetSpentUsd + budgetEstimateUsd > replayBudgetLimitUsd + 1e-9);
      const replayBudgetFields = {
        ...(replayBudgetLimitUsd !== undefined ? { replayBudgetLimitUsd } : {}),
        replayBudgetSpentUsd,
        ...(replayBudgetRemainingUsd !== undefined ? { replayBudgetRemainingUsd } : {}),
        wouldExceedReplayBudget,
      };
      if (input.previewOnly) {
        return {
          preview: true,
          budgetEstimateUsd,
          ...replayBudgetFields,
          caseCount: cases.length,
          capturedCasesCount,
          simulatedCasesCount,
          feedbackEvalCasesCount,
          tolerance,
        };
      }
      // Enforce dedicated `models.budget.replay` cap before launching sandbox replay calls (Part M.4).
      if (replayBudgetLimitUsd !== undefined && wouldExceedReplayBudget) {
        throw new WorkspaceError(
          "rate_limited",
          `Sandbox replay estimated at $${budgetEstimateUsd.toFixed(4)} would exceed the organization's monthly replay budget ($${replayBudgetSpentUsd.toFixed(4)} of $${replayBudgetLimitUsd.toFixed(4)} used). Raise models.budget.replay in Admin › Apps › AI models › Policies to continue.`,
          { detail: { state: "budget" }, retryable: false },
        );
      }
      // Fail closed: 0-case replay MUST never pass the promotion gate (Finding #3).
      if (cases.length === 0) {
        throw precondition("Sandbox replay requires at least one eligible captured or simulated case; refusing 0-case pass.");
      }

      // Hard sandbox execution: SandboxCapabilityDispatcher intercepts every side-effect capability via recording stubs,
      // answers read-only calls strictly from frozen case snapshots, and restricts network to the release's declared model connections.
      const recorder = new SandboxSideEffectRecorder();
      const collectReleaseConnections = (cfg: AiReleaseConfigSnapshot): string[] => {
        const ids: string[] = [];
        for (const r of Object.values(cfg.roles ?? {})) {
          if (r?.model?.connection) ids.push(r.model.connection);
          if (r?.fallback?.connection) ids.push(r.fallback.connection);
        }
        for (const u of Object.values(cfg.useOverrides ?? {})) {
          if (u?.model?.connection) ids.push(u.model.connection);
          for (const fb of u?.fallbacks ?? []) if (fb?.connection) ids.push(fb.connection);
        }
        for (const t of Object.values(cfg.taskOverrides ?? {})) {
          if (t?.model?.connection) ids.push(t.model.connection);
          if (t?.fallback?.connection) ids.push(t.fallback.connection);
        }
        return ids;
      };
      const sandboxDispatcher = new SandboxCapabilityDispatcher({
        recorder,
        allowedConnections: [...collectReleaseConnections(baselineConfig), ...collectReleaseConnections(candidate.config)],
        registry: capabilitiesRegistry?.(),
      });
      const byProcessAccum = new Map<string, {
        caseCount: number;
        baseExact: number;
        candExact: number;
        baseRubric: number;
        candRubric: number;
        baseOutcome: number;
        candOutcome: number;
        candWins: number;
        baseWins: number;
        ties: number;
        candFailures: number;
      }>();
      const failingCases: ReplayFailingCase[] = [];
      const feedbackEvalRegressions: ReplayFailingCase[] = [];
      let totalActualCostUsd = 0;
      // Short-circuit repeated calls to an already-failed model endpoint during one replay while STILL failing closed!
      const failedModelRefs = new Map<string, string>();

      /** Resolves the model ref for a replay case using taskOverrides -> useOverrides -> roles[useKind] (Finding #3). */
      const resolveCaseModelRef = (cfg: AiReleaseConfigSnapshot, item: ReplayCaseItem): ModelRefContract | undefined => {
        const directTask = cfg.taskOverrides?.[item.taskKey];
        if (directTask?.model && (!directTask.departmentId || directTask.departmentId === item.departmentId)) {
          return directTask.model;
        }
        const matchedTask = Object.values(cfg.taskOverrides ?? {}).find(
          (ov) => ov.useId === item.useId && (!ov.departmentId || ov.departmentId === item.departmentId),
        );
        if (matchedTask?.model) return matchedTask.model;
        const useOv = cfg.useOverrides?.[item.useId];
        if (useOv?.model) return useOv.model;
        const kind: ModelKind = declaredUses.get(item.useId)?.declaration.kind ?? "chat";
        return cfg.roles?.[kind]?.model;
      };

      const evalInSandbox = async (
        cfg: AiReleaseConfigSnapshot,
        relId: string | undefined,
        item: ReplayCaseItem,
        explicitText?: string,
      ): Promise<{ text: string; costUsd: number; failed?: boolean; error?: string }> => {
        const snapshot: SandboxCaseSnapshot = {
          caseId: item.id,
          processSlug: item.processSlug,
          taskKey: item.taskKey,
          prompt: item.prompt,
          ...(item.departmentId ? { departmentId: item.departmentId } : {}),
          expectedSummary: `route=${item.expected.route}, decision=${item.expected.decision}`,
          knownAt: item.caseTimestamp,
        };
        const bitempPort = options.bitemporalKnowledge?.();
        if (bitempPort) {
          // BP68 U.8: Pass `knownAt: caseTimestamp` when querying knowledge for a sandbox replay case so future facts never leak.
          const knowledgeAtCase = await bitempPort.searchAsKnown(context, {
            query: item.prompt.slice(0, 500),
            asOf: item.caseTimestamp,
            knownAt: item.caseTimestamp,
            limit: 5,
          }).catch(() => undefined);
          if (knowledgeAtCase) {
            snapshot.bitemporalKnowledge = {
              passagesCount: knowledgeAtCase.passages.length,
              factsCount: knowledgeAtCase.facts.length,
              conflictsCount: knowledgeAtCase.conflicts.length,
            };
          }
        }
        if (explicitText !== undefined) {
          return {
            text: synthesizeSandboxAnswer(cfg, item.processSlug, item.taskKey, item.prompt, item.expected, recorder, item.id, explicitText),
            costUsd: 0.0005,
          };
        }
        const ref = resolveCaseModelRef(cfg, item);
        const promptInstr = cfg.prompts[item.taskKey] ?? cfg.prompts[item.useId] ?? cfg.prompts[item.processSlug] ?? cfg.prompts[`${item.processSlug}.pre_review`];
        // When a live model ref is configured on this release AND evaluateModel is available, invoke it directly
        // under the `"replay"` budget meter, restrict network to release connections, and dispatch any tool calls via sandboxDispatcher.
        if (evaluateModel && ref && declaredUses.has(item.useId)) {
          const refKeyStr = `${ref.connection}\0${ref.model}`;
          const priorErr = failedModelRefs.get(refKeyStr);
          if (priorErr !== undefined) {
            sandboxDispatcher.dispatch(item.id, "approvals.request.decide", { processSlug: item.processSlug, dryRun: true }, snapshot);
            return { text: "", costUsd: 0, failed: true, error: priorErr };
          }
          const override: ReleaseModelOverride = {
            ...(relId ? { releaseId: relId } : {}),
            roles: toRoleOverrideMap(cfg),
            uses: toUseOverrideMap(cfg),
          };
          const systemPrompt = promptInstr
            ? `Sandbox replay for ${item.processSlug}. Follow policy instruction: ${promptInstr}. Output route and decision tokens.`
            : `Sandbox replay for ${item.processSlug}. Output route and decision tokens.`;
          sandboxDispatcher.dispatch(item.id, "approvals.request.decide", { processSlug: item.processSlug, dryRun: true }, snapshot);
          try {
            sandboxDispatcher.assertModelConnectionAllowed(ref.connection);
            const liveAns = await sandboxReleaseOverride.run(override, async () =>
              evaluateModel(ref, {
                use: item.useId,
                priority: "batch",
                signal: AbortSignal.timeout(3_000),
                messages: [
                  { role: "system", content: systemPrompt },
                  { role: "user", content: item.prompt },
                ],
              }, context, { meter: "replay" }),
            );
            // Intercept every tool call requested by the model via SandboxCapabilityDispatcher (0 real side effects!).
            let finalText = liveAns.text;
            let tokIn = liveAns.usage.inputTokens ?? 200;
            let tokOut = liveAns.usage.outputTokens ?? 80;
            if (liveAns.toolCalls?.length) {
              const toolResults = liveAns.toolCalls.map((tc) => ({
                type: "tool-result" as const,
                id: tc.id,
                name: tc.name,
                output: sandboxDispatcher.dispatch(item.id, tc.name, tc.input, snapshot),
              }));
              if (!finalText.trim()) {
                const followUp = await sandboxReleaseOverride.run(override, async () =>
                  evaluateModel(ref, {
                    use: item.useId,
                    priority: "batch",
                    signal: AbortSignal.timeout(3_000),
                    messages: [
                      { role: "system", content: systemPrompt },
                      { role: "user", content: item.prompt },
                      {
                        role: "assistant",
                        content: liveAns.toolCalls.map((tc) => ({ type: "tool-call" as const, id: tc.id, name: tc.name, input: tc.input })),
                      },
                      { role: "tool", content: toolResults },
                    ],
                  }, context, { meter: "replay" }),
                );
                finalText = followUp.text;
                tokIn += followUp.usage.inputTokens ?? 0;
                tokOut += followUp.usage.outputTokens ?? 0;
              }
            }
            return { text: finalText, costUsd: ((tokIn + tokOut) / 1_000_000) * 2 };
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            failedModelRefs.set(refKeyStr, errMsg);
            return { text: "", costUsd: 0, failed: true, error: errMsg };
          }
        }
        // Pure offline mode (no model connection configured yet): run deterministic config/prompt simulation.
        return {
          text: synthesizeSandboxAnswer(cfg, item.processSlug, item.taskKey, item.prompt, item.expected, recorder, item.id),
          costUsd: 0.001,
        };
      };

      for (const item of cases) {
        const overrideOut = input.simulatedOutputs?.[item.id];
        const [baseRes, candRes] = await Promise.all([
          evalInSandbox(baselineConfig, baseline?.id, item, overrideOut?.baseline),
          evalInSandbox(candidate.config, candidate.id, item, overrideOut?.candidate),
        ]);
        totalActualCostUsd += baseRes.costUsd + candRes.costUsd;

        const baseScore = baseRes.failed
          ? { exactScore: 0, rubricScore: 0, outcomePassed: false, reasons: [`baseline model call failed: ${baseRes.error ?? "unavailable"}`] }
          : scoreOutputAgainstCase(baseRes.text, item.expected);
        const candScore = candRes.failed
          ? { exactScore: 0, rubricScore: 0, outcomePassed: false, reasons: [`candidate model call failed: ${candRes.error ?? "unavailable"}`] }
          : scoreOutputAgainstCase(candRes.text, item.expected);

        const acc = byProcessAccum.get(item.processSlug) ?? {
          caseCount: 0, baseExact: 0, candExact: 0, baseRubric: 0, candRubric: 0,
          baseOutcome: 0, candOutcome: 0, candWins: 0, baseWins: 0, ties: 0, candFailures: 0,
        };
        acc.caseCount += 1;
        acc.baseExact += baseScore.exactScore;
        acc.candExact += candScore.exactScore;
        acc.baseRubric += baseScore.rubricScore;
        acc.candRubric += candScore.rubricScore;
        acc.baseOutcome += baseScore.outcomePassed ? 1 : 0;
        acc.candOutcome += candScore.outcomePassed ? 1 : 0;
        if (candRes.failed) acc.candFailures += 1;

        const baseTotal = baseScore.exactScore * 0.6 + baseScore.rubricScore * 0.4;
        const candTotal = candScore.exactScore * 0.6 + candScore.rubricScore * 0.4;
        if (candTotal > baseTotal + 0.001) acc.candWins += 1;
        else if (baseTotal > candTotal + 0.001) acc.baseWins += 1;
        else acc.ties += 1;
        byProcessAccum.set(item.processSlug, acc);

        const isFeedbackCase = feedbackEvalCaseIds.has(item.id);
        const feedbackRegressed = isFeedbackCase && (
          candRes.failed
          || !candScore.outcomePassed
          || candScore.exactScore < baseScore.exactScore
        );
        if (feedbackRegressed || candRes.failed || candScore.exactScore < baseScore.exactScore || (!candScore.outcomePassed && baseScore.outcomePassed)) {
          // De-identify raw model outputs & diff before storing failingCases (Finding #2).
          const safeBase = deidentifyText(baseRes.text.slice(0, 300), deidCtx).value;
          const safeCand = deidentifyText((candRes.failed ? `[ERROR: ${candRes.error ?? "model failed"}]` : candRes.text).slice(0, 300), deidCtx).value;
          const failEntry: ReplayFailingCase = {
            caseId: item.id,
            source: item.source,
            processSlug: item.processSlug,
            baselineOutput: safeBase,
            candidateOutput: safeCand,
            expectedSummary: `route=${item.expected.route}, decision=${item.expected.decision}`,
            reason: candScore.reasons.join("; ") || "candidate regressed relative to baseline",
            diff: `- baseline: ${safeBase.slice(0, 140)}\n+ candidate: ${safeCand.slice(0, 140)}`,
          };
          failingCases.push(failEntry);
          if (feedbackRegressed) feedbackEvalRegressions.push(failEntry);
        }
      }

      const byProcess: ReplayProcessScores[] = [];
      let allPassed = true;
      let sumBaseAcc = 0, sumCandAcc = 0, sumBaseRub = 0, sumCandRub = 0, sumBaseOut = 0, sumCandOut = 0;
      let totalCandWins = 0, totalBaseWins = 0, totalTies = 0;

      for (const [processSlug, acc] of [...byProcessAccum.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const n = Math.max(1, acc.caseCount);
        const baselineExactAccuracy = Math.round((acc.baseExact / n) * 10000) / 10000;
        const candidateExactAccuracy = Math.round((acc.candExact / n) * 10000) / 10000;
        const baselineRubricScore = Math.round((acc.baseRubric / n) * 10000) / 10000;
        const candidateRubricScore = Math.round((acc.candRubric / n) * 10000) / 10000;
        const baselineOutcomeRate = Math.round((acc.baseOutcome / n) * 10000) / 10000;
        const candidateOutcomeRate = Math.round((acc.candOutcome / n) * 10000) / 10000;
        const winOrTieRate = (acc.candWins + acc.ties) / n;

        const failureReasons: string[] = [];
        if (acc.candFailures > 0) {
          failureReasons.push(`${acc.candFailures} candidate model call(s) failed during sandbox replay`);
        }
        if (baselineExactAccuracy - candidateExactAccuracy > tolerance.maxAccuracyDrop + 1e-9) {
          failureReasons.push(`routing/exact accuracy dropped from ${baselineExactAccuracy} to ${candidateExactAccuracy} (max drop ${tolerance.maxAccuracyDrop})`);
        }
        if (baselineRubricScore - candidateRubricScore > tolerance.maxRubricDrop + 1e-9) {
          failureReasons.push(`writing rubric dropped from ${baselineRubricScore} to ${candidateRubricScore} (max drop ${tolerance.maxRubricDrop})`);
        }
        if (baselineOutcomeRate - candidateOutcomeRate > tolerance.maxOutcomeDrop + 1e-9) {
          failureReasons.push(`process outcome rate dropped from ${baselineOutcomeRate} to ${candidateOutcomeRate} (max drop ${tolerance.maxOutcomeDrop})`);
        }
        if (winOrTieRate < tolerance.minPairwiseWinOrTieRate - 1e-9) {
          failureReasons.push(`pairwise win+tie rate ${winOrTieRate.toFixed(3)} below ${tolerance.minPairwiseWinOrTieRate}`);
        }
        const procPassed = failureReasons.length === 0;
        if (!procPassed) allPassed = false;

        byProcess.push({
          processSlug,
          caseCount: acc.caseCount,
          baselineExactAccuracy,
          candidateExactAccuracy,
          baselineRubricScore,
          candidateRubricScore,
          baselineOutcomeRate,
          candidateOutcomeRate,
          candidateWins: acc.candWins,
          baselineWins: acc.baseWins,
          ties: acc.ties,
          passed: procPassed,
          failureReasons,
        });

        sumBaseAcc += acc.baseExact;
        sumCandAcc += acc.candExact;
        sumBaseRub += acc.baseRubric;
        sumCandRub += acc.candRubric;
        sumBaseOut += acc.baseOutcome;
        sumCandOut += acc.candOutcome;
        totalCandWins += acc.candWins;
        totalBaseWins += acc.baseWins;
        totalTies += acc.ties;
      }

      if (feedbackEvalRegressions.length > 0) {
        allPassed = false;
      }

      const totalCases = Math.max(1, cases.length);
      const scores: ReleaseReplayScores = {
        overallBaselineAccuracy: Math.round((sumBaseAcc / totalCases) * 10000) / 10000,
        overallCandidateAccuracy: Math.round((sumCandAcc / totalCases) * 10000) / 10000,
        overallBaselineRubric: Math.round((sumBaseRub / totalCases) * 10000) / 10000,
        overallCandidateRubric: Math.round((sumCandRub / totalCases) * 10000) / 10000,
        overallBaselineOutcome: Math.round((sumBaseOut / totalCases) * 10000) / 10000,
        overallCandidateOutcome: Math.round((sumCandOut / totalCases) * 10000) / 10000,
        candidateWins: totalCandWins,
        baselineWins: totalBaseWins,
        ties: totalTies,
        interceptedSideEffects: recorder.count,
        realSideEffectsExecuted: 0,
        capturedCasesCount,
        simulatedCasesCount,
        feedbackEvalCasesCount,
        feedbackEvalRegressions,
        byProcess,
      };

      const replay: ReleaseReplayRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        releaseId: candidate.id,
        ...(baseline ? { baselineReleaseId: baseline.id } : {}),
        status: allPassed ? "passed" : "failed",
        budgetEstimateUsd,
        actualCostUsd: Math.round(totalActualCostUsd * 1_000_000) / 1_000_000,
        caseCount: cases.length,
        tolerance,
        scores,
        failingCases,
        passed: allPassed,
        ranBy: context.actor.id,
        ranAt: now(),
      };
      const updatedRelease: AiReleaseRecord = {
        ...candidate,
        status: allPassed ? "replay_passed" : "replay_failed",
      };
      await repository.atomically(async (store) => {
        await store.putReplay(replay);
        await store.putAiRelease(updatedRelease);
      });
      await writeAudit(context, "models.release.replay", { resource: { workspace: context.workspace, type: "models.release", id: candidate.id } });
      await publishEvent(context, "models.release.replayed", {
        releaseId: candidate.id,
        replayId: replay.id,
        passed: replay.passed,
        caseCount: replay.caseCount,
        actualCostUsd: replay.actualCostUsd,
      }, candidate.id);

      return {
        preview: false,
        budgetEstimateUsd,
        ...replayBudgetFields,
        caseCount: cases.length,
        capturedCasesCount,
        simulatedCasesCount,
        feedbackEvalCasesCount,
        feedbackEvalRegressions,
        tolerance,
        replay,
        release: updatedRelease,
      };
    }),

    cap<{
      releaseId: string;
      mode: ReleaseRolloutMode;
      departmentIds?: string[];
      guardrails?: RolloutGuardrails;
      ab?: {
        baselineRate?: number;
        minimumDetectableEffect?: number;
        alpha?: number;
        power?: number;
        candidatePercent?: number;
        armAssignments?: Record<string, "baseline" | "candidate">;
      };
      startFeedbackRequest?: {
        askerLabel?: string;
        endsAt?: number;
        maxPerPerson?: number;
        questionText?: string;
      };
    }>({
      ...write,
      id: "models.release.rollout",
      acts: [{ act: "edit", resource: "models.release" }],
      description: "Starts or widens a department rollout (with process & attention guardrails) or an advanced random A/B experiment for a replay-passed AI configuration release.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["releaseId", "mode"],
        properties: {
          releaseId: { type: "string", minLength: 1 },
          mode: { enum: [...RELEASE_ROLLOUT_MODES] },
          departmentIds: { type: "array", items: { type: "string", minLength: 1 } },
          guardrails: {
            type: "object",
            additionalProperties: false,
            properties: {
              processSlug: { type: "string" },
              minFirstPassYield: { type: "number", minimum: 0, maximum: 1 },
              maxCycleTimeMs: { type: "integer", minimum: 1 },
              maxOverdueShare: { type: "number", minimum: 0, maximum: 1 },
              maxCostPerCaseUsd: { type: "number", minimum: 0 },
              minSatisfactionScore: { type: "number", minimum: 0, maximum: 5 },
              minCasesPerPersonPerWeek: { type: "number", minimum: 0 },
              maxAttentionP0PerPersonPerDay: { type: "number", minimum: 0 },
              maxDiscardRate: { type: "number", minimum: 0, maximum: 1 },
              maxTimeToDecisionMs: { type: "integer", minimum: 1 },
              minCardConfirmRate: { type: "number", minimum: 0, maximum: 1 },
              maxEscalationRate: { type: "number", minimum: 0, maximum: 1 },
              minDetailOpenRate: { type: "number", minimum: 0, maximum: 1 },
              maxBadFeedbackRate: { type: "number", minimum: 0, maximum: 1 },
            },
          },
          startFeedbackRequest: {
            type: "object",
            additionalProperties: false,
            properties: {
              askerLabel: { type: "string", minLength: 1, maxLength: 120 },
              endsAt: { type: "number" },
              maxPerPerson: { type: "integer", minimum: 1, maximum: 50 },
              questionText: { type: "string", maxLength: 400 },
            },
          },
          ab: {
            type: "object",
            additionalProperties: false,
            properties: {
              baselineRate: { type: "number", minimum: 0.01, maximum: 0.99 },
              minimumDetectableEffect: { type: "number", minimum: 0.01, maximum: 0.5 },
              alpha: { type: "number", minimum: 0.001, maximum: 0.2 },
              power: { type: "number", minimum: 0.5, maximum: 0.99 },
              candidatePercent: { type: "integer", minimum: 1, maximum: 99 },
              armAssignments: { type: "object", additionalProperties: { enum: ["baseline", "candidate"] } },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["rollout", "release"],
        properties: {
          rollout: { type: "object" },
          release: { type: "object" },
          feedbackRequestOffer: {
            type: "object",
            properties: {
              eligible: { type: "boolean" },
              targetKind: { type: "string" },
              targetId: { type: "string" },
              targetDepartments: { type: "array", items: { type: "string" } },
            },
          },
          feedbackRequest: { type: "object" },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote"], "Requires models.release.promote privilege to start or widen a release rollout.");
      if (await emergencyStop?.()?.isActive(context.workspace)) {
        throw conflict("Organization-wide emergency stop is active; starting new AI release rollouts is paused until an administrator lifts it.");
      }
      const initialRelease = await repository.getAiRelease(context.workspace, input.releaseId);
      if (!initialRelease) throw notFound(`AI release "${input.releaseId}" was not found.`);
      await validateReleaseConfig(context.workspace, initialRelease.config);

      const deptIds = [...new Set(input.departmentIds ?? [])];
      if (input.mode === "department") {
        if (deptIds.length === 0) throw invalid("Department rollout requires at least one departmentId.");
        for (const deptId of deptIds) {
          if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, deptId))) {
            throw notFound(`Department "${deptId}" does not exist or is archived.`);
          }
        }
      }
      const allDepts = memberships?.listDepartments ? await memberships.listDepartments(context.workspace) : [];
      const expandDepts = (ids: readonly string[]) => {
        const set = new Set<string>();
        for (const id of ids) {
          for (const memberDept of departmentSubtreeIds(allDepts, id)) set.add(memberDept);
        }
        return set;
      };
      const requestedScope = input.mode === "department" ? expandDepts(deptIds) : new Set<string>();

      let abConfig: ReleaseAbConfig | undefined;
      if (input.mode === "ab") {
        const baselineRate = input.ab?.baselineRate ?? 0.8;
        const mde = input.ab?.minimumDetectableEffect ?? 0.05;
        const alpha = input.ab?.alpha ?? 0.05;
        const power = input.ab?.power ?? 0.8;
        const minSampleSizePerArm = computeAbMinSampleSizePerArm(baselineRate, mde, alpha, power);
        abConfig = {
          baselineRate,
          minimumDetectableEffect: mde,
          alpha,
          power,
          minSampleSizePerArm,
          candidatePercent: input.ab?.candidatePercent ?? 50,
          ...(input.ab?.armAssignments ? { armAssignments: input.ab.armAssignments } : {}),
          observations: { baselineTrials: 0, baselineSuccesses: 0, candidateTrials: 0, candidateSuccesses: 0 },
        };
      }

      let rollout!: ReleaseRolloutRecord;
      let updatedRelease!: AiReleaseRecord;
      await repository.atomically(async (store) => {
        const release = await store.getAiRelease(context.workspace, input.releaseId);
        if (!release) throw notFound(`AI release "${input.releaseId}" was not found.`);
        if (release.status !== "replay_passed" && release.status !== "rolling_out") {
          throw precondition(`Release "${release.name}" cannot roll out in status "${release.status}": it must pass sandbox replay first (M.4).`);
        }
        const existingActive = await store.listReleaseRollouts(context.workspace, { status: "active" });
        if (input.mode === "ab") {
          const conflictingAb = existingActive.find((r) => r.mode === "ab");
          if (conflictingAb) {
            throw conflict(`Another A/B rollout ("${conflictingAb.id}") is already active in this organization.`);
          }
        } else {
          for (const existing of existingActive) {
            if (existing.mode !== "department") continue;
            const existingScope = expandDepts(existing.departmentIds);
            if ([...requestedScope].some((id) => existingScope.has(id))) {
              throw conflict(`Department rollout overlaps with active rollout "${existing.id}" on release "${existing.releaseId}".`);
            }
          }
        }

        rollout = {
          id: randomUUID(),
          workspace: context.workspace,
          releaseId: release.id,
          mode: input.mode,
          departmentIds: deptIds,
          ...(abConfig ? { abConfig } : {}),
          guardrails: input.guardrails ?? {},
          status: "active",
          startedBy: context.actor.id,
          startedAt: now(),
        };
        updatedRelease = { ...release, status: "rolling_out" };
        await store.putReleaseRollout(rollout);
        await store.putAiRelease(updatedRelease);
      });
      await writeAudit(context, "models.release.rollout", { resource: { workspace: context.workspace, type: "models.release", id: updatedRelease.id } });
      await publishEvent(context, "models.release.rolledout", {
        releaseId: updatedRelease.id,
        rolloutId: rollout.id,
        mode: rollout.mode,
        departmentIds: rollout.departmentIds,
      }, updatedRelease.id);
      const feedbackRequestOffer = {
        eligible: true,
        targetKind: "release_rollout" as const,
        targetId: rollout.id,
        targetDepartments: rollout.departmentIds,
      };
      let feedbackRequest: Record<string, unknown> | undefined;
      if (input.startFeedbackRequest && capabilitiesRegistry?.()) {
        const defaultEndsAt = now() + 7 * 86_400_000;
        const createdReq = await capabilitiesRegistry()!.execute("copilot.feedbackRequest.create", {
          askerLabel: input.startFeedbackRequest.askerLabel?.trim() || "AI Release Team",
          targetKind: "release_rollout",
          targetId: updatedRelease.id,
          targetLabel: updatedRelease.name,
          targetDepartments: rollout.departmentIds,
          endsAt: input.startFeedbackRequest.endsAt ?? defaultEndsAt,
          ...(input.startFeedbackRequest.maxPerPerson !== undefined ? { maxPerPerson: input.startFeedbackRequest.maxPerPerson } : {}),
          ...(input.startFeedbackRequest.questionText ? { questionText: input.startFeedbackRequest.questionText } : {}),
        }, context).catch(() => undefined) as Record<string, unknown> | undefined;
        if (createdReq) feedbackRequest = createdReq;
      }
      return {
        rollout,
        release: updatedRelease,
        feedbackRequestOffer,
        ...(feedbackRequest ? { feedbackRequest } : {}),
      };
    }),

    cap<{
      rolloutId?: string;
      attentionMetrics?: GuardrailAttentionInput;
    }>({
      ...write,
      id: "models.release.guardrails.check",
      acts: [{ act: "run_once", resource: "models.release" }],
      description: "Checks all 6 live M.2 process outcome measures and all 6 K.9 attention measures against active release rollout guardrails. On any breach, automatically stops the rollout, rolls back the department in one step, and sends a P0 alert to the initiating administrator.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          rolloutId: { type: "string", minLength: 1 },
          attentionMetrics: {
            type: "object",
            additionalProperties: false,
            properties: {
              p0PerPersonPerDay: { type: "number", minimum: 0 },
              discardRate: { type: "number", minimum: 0, maximum: 1 },
              avgTimeToDecisionMs: { type: "integer", minimum: 0 },
              cardConfirmRate: { type: "number", minimum: 0, maximum: 1 },
              escalationRate: { type: "number", minimum: 0, maximum: 1 },
              detailOpenRate: { type: "number", minimum: 0, maximum: 1 },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["checked", "breached", "rollbacks"],
        properties: {
          checked: { type: "integer" },
          breached: { type: "integer" },
          rollbacks: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.process.manage"], "Requires release or process privileges to check rollout guardrails.");
      const active = input.rolloutId
        ? [await repository.getReleaseRollout(context.workspace, input.rolloutId)].filter((r): r is ReleaseRolloutRecord => Boolean(r && r.status === "active"))
        : await repository.listReleaseRollouts(context.workspace, { status: "active" });
      return evaluateGuardrails(context.workspace, context, active, input.attentionMetrics);
    }),

    cap<{
      rolloutId: string;
      addObservations?: { baselineTrials: number; baselineSuccesses: number; candidateTrials: number; candidateSuccesses: number };
    }>({
      ...writeIdemp,
      id: "models.release.ab.evaluate",
      acts: [{ act: "edit", resource: "models.release" }],
      description: "Records optional arm observations and evaluates an A/B release experiment against its statistical power minimum sample size, refusing to call a winner before both arms reach the threshold.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["rolloutId"],
        properties: {
          rolloutId: { type: "string", minLength: 1 },
          addObservations: {
            type: "object",
            additionalProperties: false,
            required: ["baselineTrials", "baselineSuccesses", "candidateTrials", "candidateSuccesses"],
            properties: {
              baselineTrials: { type: "integer", minimum: 0 },
              baselineSuccesses: { type: "integer", minimum: 0 },
              candidateTrials: { type: "integer", minimum: 0 },
              candidateSuccesses: { type: "integer", minimum: 0 },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["rolloutId", "readyToCallWinner", "minSampleSizePerArm", "baselineTrials", "candidateTrials", "baselineRate", "candidateRate", "winner", "reason"],
        properties: {
          rolloutId: { type: "string" },
          readyToCallWinner: { type: "boolean" },
          minSampleSizePerArm: { type: "integer" },
          baselineTrials: { type: "integer" },
          candidateTrials: { type: "integer" },
          baselineRate: { type: "number" },
          candidateRate: { type: "number" },
          winner: { enum: ["candidate", "baseline", "inconclusive"] },
          reason: { type: "string" },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote", "models.learning.manage"], "Requires release privileges to evaluate A/B rollouts.");
      const rollout = await repository.getReleaseRollout(context.workspace, input.rolloutId);
      if (!rollout || rollout.mode !== "ab" || !rollout.abConfig) {
        throw notFound(`A/B rollout "${input.rolloutId}" was not found.`);
      }
      let nextAb = rollout.abConfig;
      if (input.addObservations) {
        if (rollout.status !== "active") {
          throw precondition(`Cannot add observations to A/B rollout "${rollout.id}" in closed status "${rollout.status}".`);
        }
        if (
          input.addObservations.baselineSuccesses > input.addObservations.baselineTrials
          || input.addObservations.candidateSuccesses > input.addObservations.candidateTrials
        ) {
          throw invalid("Observed successes cannot exceed observed trials for either A/B arm.");
        }
        const prev = nextAb.observations ?? { baselineTrials: 0, baselineSuccesses: 0, candidateTrials: 0, candidateSuccesses: 0 };
        nextAb = {
          ...nextAb,
          observations: {
            baselineTrials: prev.baselineTrials + input.addObservations.baselineTrials,
            baselineSuccesses: prev.baselineSuccesses + input.addObservations.baselineSuccesses,
            candidateTrials: prev.candidateTrials + input.addObservations.candidateTrials,
            candidateSuccesses: prev.candidateSuccesses + input.addObservations.candidateSuccesses,
          },
        };
        await repository.putReleaseRollout({ ...rollout, abConfig: nextAb });
      }
      return { rolloutId: rollout.id, ...evaluateAbExperiment(nextAb) };
    }),

    cap<{
      releaseId: string;
      resolvedFeedback?: {
        skillId?: string;
        taskId?: string;
        reasons?: FeedbackReason[];
        summary: string;
      };
    }>({
      ...writeIdemp,
      id: "models.release.promote",
      acts: [{ act: "publish", resource: "models.release" }],
      description: "Promotes a replay-passed or rolling-out AI configuration release to active for the whole organization. Requires the models.release.promote privilege, supersedes the prior active release, and optionally sends one-time aggregate resolution updates to reporters of fixed feedback.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["releaseId"],
        properties: {
          releaseId: { type: "string", minLength: 1 },
          resolvedFeedback: {
            type: "object",
            additionalProperties: false,
            required: ["summary"],
            properties: {
              skillId: { type: "string", minLength: 1 },
              taskId: { type: "string", minLength: 1 },
              reasons: { type: "array", items: { type: "string", enum: [...feedbackReasons] } },
              summary: { type: "string", minLength: 1, maxLength: 400 },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["release"],
        properties: {
          release: { type: "object" },
          previousReleaseId: { type: "string" },
          resolvedFeedback: {
            type: "object",
            required: ["notifiedCount", "resolvedFeedbackCount"],
            properties: {
              notifiedCount: { type: "integer", minimum: 0 },
              resolvedFeedbackCount: { type: "integer", minimum: 0 },
            },
          },
        },
      },
    }, async ({ releaseId, resolvedFeedback: resolvedInput }, context) => {
      await requireAdminPrivilege(context, ["models.release.promote"], "Promoting an AI configuration release requires the models.release.promote privilege.");
      if (await emergencyStop?.()?.isActive(context.workspace)) {
        throw conflict("Emergency stop is active: AI configuration releases cannot be promoted until the stop is lifted.");
      }
      const preCheck = await repository.getAiRelease(context.workspace, releaseId);
      if (!preCheck) throw notFound(`AI release "${releaseId}" was not found.`);
      if (preCheck.status !== "replay_passed" && preCheck.status !== "rolling_out") {
        throw precondition(`Release "${preCheck.name}" cannot be promoted from status "${preCheck.status}": it must pass sandbox replay first.`);
      }
      const preRollouts = await repository.listReleaseRollouts(context.workspace, { releaseId: preCheck.id, status: "active" });
      for (const abRollout of preRollouts) {
        if (abRollout.mode === "ab" && abRollout.abConfig) {
          const evalRes = evaluateAbExperiment(abRollout.abConfig);
          if (!evalRes.readyToCallWinner) {
            throw precondition(`A/B rollout "${abRollout.id}" cannot call a winner yet: ${evalRes.reason}`);
          }
          if (evalRes.winner === "baseline") {
            throw precondition(`A/B rollout "${abRollout.id}" cannot be promoted because baseline outperformed candidate: ${evalRes.reason}`);
          }
        }
      }
      await validateReleaseConfig(context.workspace, preCheck.config);

      // Apply full AI config snapshot BEFORE marking the release "active" so any setting lock or skill collision cannot leave it half-applied.
      const prevActiveBeforeSync = await repository.getActiveAiRelease(context.workspace);
      await syncRoleBindingsFromRelease(context.workspace, preCheck, context.actor.id, context);

      const ts = now();
      let promoted!: AiReleaseRecord;
      let previousId: string | undefined;
      try {
        await repository.atomically(async (store) => {
          const release = await store.getAiRelease(context.workspace, releaseId);
          if (!release) throw notFound(`AI release "${releaseId}" was not found.`);
          if (release.status !== "replay_passed" && release.status !== "rolling_out") {
            throw precondition(`Release "${release.name}" cannot be promoted from status "${release.status}": it must pass sandbox replay first.`);
          }
          const activeRollouts = await store.listReleaseRollouts(context.workspace, { releaseId: release.id, status: "active" });
          for (const abRollout of activeRollouts) {
            if (abRollout.mode === "ab" && abRollout.abConfig) {
              const evalRes = evaluateAbExperiment(abRollout.abConfig);
              if (!evalRes.readyToCallWinner) {
                throw precondition(`A/B rollout "${abRollout.id}" cannot call a winner yet: ${evalRes.reason}`);
              }
              if (evalRes.winner === "baseline") {
                throw precondition(`A/B rollout "${abRollout.id}" cannot be promoted because baseline outperformed candidate: ${evalRes.reason}`);
              }
            }
          }
          const previous = await store.getActiveAiRelease(context.workspace);
          if (previous && previous.id !== release.id) {
            previousId = previous.id;
            await store.putAiRelease({ ...previous, status: "superseded" });
          }
          promoted = { ...release, status: "active", promotedAt: ts };
          await store.putAiRelease(promoted);
          for (const r of activeRollouts) {
            await store.putReleaseRollout({ ...r, status: "promoted", endedAt: ts });
          }
        });
      } catch (err) {
        if (prevActiveBeforeSync && prevActiveBeforeSync.id !== preCheck.id) {
          await syncRoleBindingsFromRelease(context.workspace, prevActiveBeforeSync, context.actor.id, context).catch(() => undefined);
        }
        throw err;
      }
      await writeAudit(context, "models.release.promote", { resource: { workspace: context.workspace, type: "models.release", id: promoted.id } });
      await publishEvent(context, "models.release.promoted", {
        releaseId: promoted.id,
        versionNumber: promoted.versionNumber,
        ...(previousId ? { previousReleaseId: previousId } : {}),
      }, promoted.id);
      let resolvedFeedbackResult: { notifiedCount: number; resolvedFeedbackCount: number } | undefined;
      if (resolvedInput?.summary && options.aiFeedback?.()) {
        resolvedFeedbackResult = await options.aiFeedback()!.notifyResolvedFeedback(context, {
          releaseId: promoted.id,
          ...(resolvedInput.skillId ? { skillId: resolvedInput.skillId } : {}),
          ...(resolvedInput.taskId ? { taskId: resolvedInput.taskId } : {}),
          ...(resolvedInput.reasons ? { reasons: resolvedInput.reasons } : {}),
          summary: resolvedInput.summary,
        }).catch(() => undefined);
      }
      return {
        release: promoted,
        ...(previousId ? { previousReleaseId: previousId } : {}),
        ...(resolvedFeedbackResult ? { resolvedFeedback: resolvedFeedbackResult } : {}),
      };
    }),

    cap<{ releaseId: string; rolloutId?: string; reason?: string }>({
      ...writeIdemp,
      id: "models.release.rollback",
      acts: [{ act: "restore", resource: "models.release" }],
      description: "Rolls back an active AI configuration release or department/A/B rollout in a single step, immediately restoring the parent release and baseline model role bindings.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["releaseId"],
        properties: {
          releaseId: { type: "string", minLength: 1 },
          rolloutId: { type: "string", minLength: 1 },
          reason: { type: "string", maxLength: 500 },
        },
      },
      output: {
        type: "object",
        required: ["release"],
        properties: { release: { type: "object" }, restoredRelease: { type: "object" } },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.release.promote"], "Rolling back an AI release requires the models.release.promote privilege.");
      const ts = now();
      let updatedRelease!: AiReleaseRecord;
      let restoredRelease: AiReleaseRecord | undefined;

      // When rolling back an active release to its parent, reconcile parent config BEFORE flipping status so failures never leave status half-applied.
      const preRelease = await repository.getAiRelease(context.workspace, input.releaseId);
      if (!preRelease) throw notFound(`AI release "${input.releaseId}" was not found.`);
      const preParent = !input.rolloutId && preRelease.status === "active" && preRelease.parentReleaseId
        ? await repository.getAiRelease(context.workspace, preRelease.parentReleaseId)
        : undefined;
      if (preParent) {
        await syncRoleBindingsFromRelease(context.workspace, preParent, context.actor.id, context);
      }

      try {
        await repository.atomically(async (store) => {
          const release = await store.getAiRelease(context.workspace, input.releaseId);
          if (!release) throw notFound(`AI release "${input.releaseId}" was not found.`);
          const wasActive = release.status === "active";
          const activeRollouts = await store.listReleaseRollouts(context.workspace, { releaseId: release.id, status: "active" });

          if (input.rolloutId) {
            const target = activeRollouts.find((r) => r.id === input.rolloutId);
            if (!target) throw notFound(`Active rollout "${input.rolloutId}" was not found on release "${release.id}".`);
            await store.putReleaseRollout({
              ...target,
              status: "rolled_back",
              breachReason: input.reason ?? "Manual administrator rollback",
              endedAt: ts,
            });
            const remaining = activeRollouts.filter((r) => r.id !== target.id);
            if (!wasActive && remaining.length === 0) {
              updatedRelease = { ...release, status: "rolled_back", rolledBackAt: ts };
              await store.putAiRelease(updatedRelease);
            } else {
              updatedRelease = release;
            }
            return;
          }

          const parent = release.parentReleaseId ? await store.getAiRelease(context.workspace, release.parentReleaseId) : undefined;
          updatedRelease = { ...release, status: "rolled_back", rolledBackAt: ts };
          await store.putAiRelease(updatedRelease);
          for (const r of activeRollouts) {
            await store.putReleaseRollout({
              ...r,
              status: "rolled_back",
              breachReason: input.reason ?? "Manual administrator rollback",
              endedAt: ts,
            });
          }
          if (wasActive && parent) {
            restoredRelease = { ...parent, status: "active", promotedAt: ts };
            await store.putAiRelease(restoredRelease);
          }
        });
      } catch (err) {
        if (preParent) {
          await syncRoleBindingsFromRelease(context.workspace, preRelease, context.actor.id, context).catch(() => undefined);
        }
        throw err;
      }
      if (restoredRelease && restoredRelease.id !== preParent?.id) {
        await syncRoleBindingsFromRelease(context.workspace, restoredRelease, context.actor.id, context);
      }
      await writeAudit(context, "models.release.rollback", { resource: { workspace: context.workspace, type: "models.release", id: updatedRelease.id } });
      await publishEvent(context, "models.release.rolledback", {
        releaseId: updatedRelease.id,
        ...(input.rolloutId ? { rolloutId: input.rolloutId } : {}),
        ...(restoredRelease ? { restoredReleaseId: restoredRelease.id } : {}),
        automatic: false,
        ...(input.reason ? { reason: input.reason } : {}),
      }, updatedRelease.id);
      return { release: updatedRelease, ...(restoredRelease ? { restoredRelease } : {}) };
    }),

    // ==================== M.6: Automatic Private Call Traces (L.6: NO userId!) ====================
    cap<{
      useId?: string;
      taskId?: string;
      processId?: string;
      releaseId?: string;
      departmentId?: string;
      correlationId?: string;
      status?: ModelCallTraceRecord["status"];
      from?: number;
      to?: number;
      limit?: number;
    }>({
      ...look,
      id: "models.trace.list",
      audited: true,
      acts: [{ act: "read", resource: "models.trace" }],
      description: "Lists automatic ontology-redacted model call traces for process diagnosis and specialist evaluation (M.6). Requires models.trace.read privilege, is audited, and strictly forbids per-person filtering (L.6).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          useId: { type: "string" },
          taskId: { type: "string" },
          processId: { type: "string" },
          releaseId: { type: "string" },
          departmentId: { type: "string" },
          correlationId: { type: "string" },
          status: { enum: ["done", "failed", "fallback_done", "degraded_rules_only"] },
          from: { type: "integer" },
          to: { type: "integer" },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: {
        type: "object",
        required: ["traces"],
        properties: { traces: { type: "array", items: { type: "object" } } },
      },
    }, async (input, context) => {
      // L.6 defense-in-depth: refuse any person filter even if invoked directly bypassing schema validation.
      const raw = input as Record<string, unknown>;
      if ("userId" in raw || "personId" in raw || "actorId" in raw) {
        throw forbidden("Per-person trace queries are strictly prohibited under Part L.6 (decision 0077).");
      }
      await requireAdminPrivilege(context, ["models.trace.read"], "Reading model call traces requires the models.trace.read privilege (M.6).");
      await writeAudit(context, "models.trace.list", { resource: { workspace: context.workspace, type: "models.trace", id: "list" } }, true);

      const [policies, allDepts, retentionDays] = await Promise.all([
        learningRepository.listPolicies(context.workspace),
        memberships?.listDepartments ? memberships.listDepartments(context.workspace) : Promise.resolve([]),
        configuration.value<number>(TRACE_RETENTION_KEY, placesOf(context.workspace)).catch(() => undefined),
      ]);
      const retentionCutoff = now() - Math.max(1, retentionDays ?? DEFAULT_TRACE_RETENTION_DAYS) * 86_400_000;
      const effectiveFrom = Math.max(input.from ?? 0, retentionCutoff);
      const traces = (await repository.listCallTraces(context.workspace, { ...input, from: effectiveFrom }))
        .filter((tr) => tr.createdAt >= retentionCutoff);
      return {
        traces: traces.map((tr) => {
          const chain = departmentAncestorChain(allDepts, tr.departmentId);
          const app = declaredUses.get(tr.useId)?.module ?? tr.useId.split(".")[0] ?? "*";
          const allowRedactedIo = resolveLayeredCapturePolicy(policies, chain, app).contentCapture;
          if (!allowRedactedIo) {
            const { redactedIo: _stripped, ...rest } = tr;
            return rest;
          }
          return tr;
        }),
      };
    }),

    cap<{ id: string }>({
      ...look,
      id: "models.trace.get",
      audited: true,
      acts: [{ act: "read", resource: "models.trace" }],
      description: "Reads one automatic model call trace by id (M.6). Requires models.trace.read privilege, enforces recordedFirst auditing, and withholds I/O summaries unless content capture is on for the trace's department.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: { type: "object", required: ["trace"], properties: { trace: { type: "object" } } },
    }, async ({ id }, context) => {
      await requireAdminPrivilege(context, ["models.trace.read"], "Reading model call traces requires the models.trace.read privilege (M.6).");
      await writeAudit(context, "models.trace.get", { resource: { workspace: context.workspace, type: "models.trace", id } }, true);
      const [tr, policies, allDepts, retentionDays] = await Promise.all([
        repository.getCallTrace(context.workspace, id),
        learningRepository.listPolicies(context.workspace),
        memberships?.listDepartments ? memberships.listDepartments(context.workspace) : Promise.resolve([]),
        configuration.value<number>(TRACE_RETENTION_KEY, placesOf(context.workspace)).catch(() => undefined),
      ]);
      const retentionCutoff = now() - Math.max(1, retentionDays ?? DEFAULT_TRACE_RETENTION_DAYS) * 86_400_000;
      if (!tr || tr.createdAt < retentionCutoff) throw notFound(`Model call trace "${id}" was not found.`);
      const chain = departmentAncestorChain(allDepts, tr.departmentId);
      const app = declaredUses.get(tr.useId)?.module ?? tr.useId.split(".")[0] ?? "*";
      const allowRedactedIo = resolveLayeredCapturePolicy(policies, chain, app).contentCapture;
      if (!allowRedactedIo) {
        const { redactedIo: _stripped, ...rest } = tr;
        return { trace: rest };
      }
      return { trace: tr };
    }),

    // ==================== M.7: Task Cards & 4-Level Precedence ====================
    cap<{ useId?: string }>({
      ...look,
      id: "models.task.list",
      acts: [{ act: "read", resource: "models.task" }],
      description: "Lists task cards declared under AI model uses (M.7), including input/output shapes, evaluation metrics, specialist overrides, fallback models, and binding constraints.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: { useId: { type: "string" } },
      },
      output: { type: "object", required: ["tasks"], properties: { tasks: { type: "array", items: { type: "object" } } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage", "models.budget.manage"], "Requires task management privileges to list task cards.");
      return { tasks: await repository.listTasks(context.workspace, input.useId) };
    }),

    cap<{ id: string }>({
      ...look,
      id: "models.task.get",
      acts: [{ act: "read", resource: "models.task" }],
      description: "Reads one model task card by id (M.7), showing its declared use, input/output schemas, metric, evaluation release, specialist override, fallback model, and constraints.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: { type: "object", required: ["task"], properties: { task: { type: "object" } } },
    }, async ({ id }, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage", "models.budget.manage"], "Requires task management privileges to inspect a task card.");
      const task = await repository.getTask(context.workspace, id);
      if (!task) throw notFound(`Task card "${id}" was not found.`);
      return { task };
    }),

    cap<{
      id?: string;
      useId: string;
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      metricName?: string;
      evalReleaseId?: string;
      ownerUserId?: string;
      overrideModel?: ModelRefContract | null;
      fallbackModel?: ModelRefContract | null;
      constraints?: TaskBindingConstraints;
    }>({
      ...writeIdemp,
      id: "models.task.upsert",
      acts: [{ act: "edit", resource: "models.task" }],
      description: "Creates or updates a task card under a declared AI model use (M.7), configuring its input/output schemas, quality metric, optional specialist model override, fallback model, and private/cost/latency constraints.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["useId", "name"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 120 },
          useId: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: "string", maxLength: 1000 },
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          metricName: { type: "string", minLength: 1, maxLength: 80 },
          evalReleaseId: { type: "string" },
          ownerUserId: { type: "string" },
          overrideModel: { oneOf: [refSchema, { type: "null" }] },
          fallbackModel: { oneOf: [refSchema, { type: "null" }] },
          constraints: {
            type: "object",
            additionalProperties: false,
            properties: {
              privateOnly: { type: "boolean" },
              costCeilingUsd: { type: "number", minimum: 0 },
              latencyCeilingMs: { type: "integer", minimum: 1 },
              minConfidence: { type: "number", minimum: 0, maximum: 1 },
            },
          },
        },
      },
      output: { type: "object", required: ["task"], properties: { task: { type: "object" } } },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.learning.manage"], "Requires models.process.manage privilege to edit task cards.");
      const declared = declaredUses.get(input.useId);
      if (!declared) {
        throw notFound(`No module declares the AI use "${input.useId}".`);
      }
      const id = input.id?.trim() || randomUUID();
      const existing = await repository.getTask(context.workspace, id);
      const ts = now();
      const overrideConn = input.overrideModel === null ? undefined : (input.overrideModel?.connection ?? existing?.overrideConnectionId);
      const overrideMod = input.overrideModel === null ? undefined : (input.overrideModel?.model ?? existing?.overrideModelId);
      const fbConn = input.fallbackModel === null ? undefined : (input.fallbackModel?.connection ?? existing?.fallbackConnectionId);
      const fbMod = input.fallbackModel === null ? undefined : (input.fallbackModel?.model ?? existing?.fallbackModelId);
      const resolvedEvalReleaseId = input.evalReleaseId !== undefined ? input.evalReleaseId.trim() : existing?.evalReleaseId;
      const needs = declared.declaration.needs ?? [];

      // L.3 Replay Gate + Model Validation: whenever an override is present and overrideModel, evalReleaseId,
      // or useId is created/changed, re-validate enabled models/allowedModels AND the replay-passed release!
      const mustValidateOverride = Boolean(
        overrideConn
        && overrideMod
        && (input.overrideModel !== undefined || input.evalReleaseId !== undefined || !existing || existing.useId !== input.useId),
      );
      if (mustValidateOverride && overrideConn && overrideMod) {
        await validateModelRef(context.workspace, { connection: overrideConn, model: overrideMod }, declared.declaration.kind, needs);
        if (!resolvedEvalReleaseId) {
          throw precondition("Setting a specialist task override requires evalReleaseId referencing a replay-passed AI release containing that override (Part L.3).");
        }
        const evalRel = await repository.getAiRelease(context.workspace, resolvedEvalReleaseId);
        if (!evalRel || !["replay_passed", "rolling_out", "active"].includes(evalRel.status)) {
          throw precondition(`Release "${resolvedEvalReleaseId}" has not passed sandbox replay; cannot attach specialist task override (Part L.3).`);
        }
        const matchesOverride = Object.entries(evalRel.config.taskOverrides ?? {}).some(
          ([k, ov]) =>
            ov.useId === input.useId
            && (k === id || ov.taskId === id)
            && ov.model.connection === overrideConn
            && ov.model.model === overrideMod,
        );
        if (!matchesOverride) {
          throw precondition(`Release "${resolvedEvalReleaseId}" does not contain the specialist task override ${overrideConn}/${overrideMod} for task "${id}" and use "${input.useId}" (Part L.3).`);
        }
      }
      const mustValidateFallback = Boolean(
        fbConn
        && fbMod
        && (input.fallbackModel !== undefined || !existing || existing.useId !== input.useId),
      );
      if (mustValidateFallback && fbConn && fbMod) {
        await validateModelRef(context.workspace, { connection: fbConn, model: fbMod }, declared.declaration.kind, needs);
      }

      const task: ModelTaskCard = {
        id,
        workspace: context.workspace,
        useId: input.useId,
        name: input.name.trim(),
        description: input.description ?? existing?.description ?? "",
        inputSchema: input.inputSchema ?? existing?.inputSchema ?? { type: "object" },
        outputSchema: input.outputSchema ?? existing?.outputSchema ?? { type: "object" },
        metricName: input.metricName ?? existing?.metricName ?? "accuracy",
        ...(resolvedEvalReleaseId ? { evalReleaseId: resolvedEvalReleaseId } : {}),
        ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : existing?.ownerUserId ? { ownerUserId: existing.ownerUserId } : { ownerUserId: context.actor.id }),
        ...(overrideConn && overrideMod ? { overrideConnectionId: overrideConn, overrideModelId: overrideMod } : {}),
        ...(fbConn && fbMod ? { fallbackConnectionId: fbConn, fallbackModelId: fbMod } : {}),
        constraints: input.constraints ?? existing?.constraints ?? {},
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };
      await repository.putTask(task);
      await writeAudit(context, "models.task.upsert", { resource: { workspace: context.workspace, type: "models.task", id: task.id } });
      await publishEvent(context, "models.task.updated", { taskId: task.id, useId: task.useId, action: "upserted" }, task.id);
      return { task };
    }),

    cap<{ id: string }>({
      ...adminBase,
      kind: "command",
      effect: "destructive",
      idempotent: true,
      requires: { scopes: ["write"] },
      id: "models.task.delete",
      acts: [{ act: "delete", resource: "models.task" }],
      description: "Deletes a model task card by id from the organization's task catalog, removing its specialist model override and constraints and returning whether a card was deleted.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: { type: "object", required: ["deleted"], properties: { deleted: { type: "boolean" } } },
    }, async ({ id }, context) => {
      await requireAdminPrivilege(context, ["models.process.manage"], "Requires models.process.manage privilege to delete task cards.");
      const existing = await repository.getTask(context.workspace, id);
      const deleted = await repository.deleteTask(context.workspace, id);
      if (deleted && existing) {
        await publishEvent(context, "models.task.updated", { taskId: id, useId: existing.useId, action: "deleted" }, id);
      }
      return { deleted };
    }),

    cap<{ useId: string; taskId?: string; departmentId?: string; flowStepModel?: ModelRefContract }>({
      ...look,
      id: "models.task.resolve",
      acts: [{ act: "read", resource: "models.task" }],
      description: "Resolves the effective model binding for a call using M.7 4-level precedence (1. flow step explicit model -> 2. task override -> 3. use override -> 4. Part R role via active release) while enforcing private/cost/latency constraints.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["useId"],
        properties: {
          useId: { type: "string", minLength: 1 },
          taskId: { type: "string" },
          departmentId: { type: "string" },
          flowStepModel: refSchema,
        },
      },
      output: {
        type: "object",
        required: ["level", "fallbacks", "constraintsApplied", "skippedCandidates"],
        properties: {
          level: { enum: ["flow_step", "task_override", "use_override", "role"] },
          primary: refSchema,
          fallbacks: { type: "array", items: refSchema },
          releaseId: { type: "string" },
          arm: { type: "string" },
          constraintsApplied: { type: "array", items: { type: "string" } },
          skippedCandidates: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      await requireAdminPrivilege(context, ["models.process.manage", "models.budget.manage", "models.learning.manage"], "Requires model administration privileges to inspect task binding resolution.");
      return resolveTaskBinding({
        workspace: context.workspace,
        useId: input.useId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
        ...(input.flowStepModel ? { flowStepModel: input.flowStepModel } : {}),
        context,
      });
    }),
  ];

  // Register our release resolver into BP61's MODEL_ROLES_PORT so Part R role resolution is release-aware!
  rolesPort.registerReleaseResolver(releaseResolver);

  return {
    capabilities,
    releaseResolver,
    recordCallTrace,
    notifyProviderDegraded,
    resolveTaskBinding,
    resolveBindingForCall,
    handleModelFallback,
    recordSpecialistFallback,
    checkAllActiveRollouts,
  };
}
