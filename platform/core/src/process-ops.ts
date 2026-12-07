import type { EventDefinition } from "./event.ts";

/*
 * Shared contracts for BP59: Part M (Process Operations / LLMOps) + Part L (Learning Loop & Specialist Models).
 *
 * Pure TypeScript types, constants, event definitions, structural diff helpers, A/B statistical sample-size
 * power calculation, and ADR 0019 base-model license compliance validation.
 */

export const AI_RELEASE_STATUSES = [
  "draft",
  "replaying",
  "replay_passed",
  "replay_failed",
  "rolling_out",
  "active",
  "rolled_back",
  "superseded",
] as const;
export type AiReleaseStatus = (typeof AI_RELEASE_STATUSES)[number];

export const RELEASE_ROLLOUT_MODES = ["department", "ab"] as const;
export type ReleaseRolloutMode = (typeof RELEASE_ROLLOUT_MODES)[number];

export const RELEASE_ROLLOUT_STATUSES = ["active", "promoted", "rolled_back"] as const;
export type ReleaseRolloutStatus = (typeof RELEASE_ROLLOUT_STATUSES)[number];

export const PROCESS_SOURCE_KINDS = ["discovered", "declared"] as const;
export type ProcessSourceKind = (typeof PROCESS_SOURCE_KINDS)[number];

export const PROCESS_OUTCOMES = ["completed", "reworked", "overdue", "abandoned", "running"] as const;
export type ProcessOutcome = (typeof PROCESS_OUTCOMES)[number];

export const LEARNING_PROPOSAL_KINDS = ["skill", "flow"] as const;
export type LearningProposalKind = (typeof LEARNING_PROPOSAL_KINDS)[number];

export const LEARNING_PROPOSAL_SCOPES = ["personal", "organization"] as const;
export type LearningProposalScope = (typeof LEARNING_PROPOSAL_SCOPES)[number];

export const LEARNING_PROPOSAL_STATUSES = ["proposed", "accepted", "declined"] as const;
export type LearningProposalStatus = (typeof LEARNING_PROPOSAL_STATUSES)[number];

export const TRAINED_ASSET_STATUSES = ["registered", "evaluated", "promoted", "retired"] as const;
export type TrainedAssetStatus = (typeof TRAINED_ASSET_STATUSES)[number];

export interface ModelRefContract {
  connection: string;
  model: string;
}

export interface ReleaseRoleConfig {
  model: ModelRefContract;
  fallback?: ModelRefContract;
}

export interface ReleaseUseOverrideConfig {
  model: ModelRefContract;
  fallbacks?: ModelRefContract[];
  reason?: string;
}

export interface ReleaseTaskOverrideConfig {
  taskId: string;
  useId: string;
  departmentId?: string;
  groupId?: string;
  model: ModelRefContract;
  fallback?: ModelRefContract;
  constraints?: TaskBindingConstraints;
}

export interface AiReleaseConfigSnapshot {
  roles: Record<string, ReleaseRoleConfig>;
  useOverrides: Record<string, ReleaseUseOverrideConfig>;
  taskOverrides: Record<string, ReleaseTaskOverrideConfig>;
  skills: Record<string, string>;
  prompts: Record<string, string>;
  secretaryRules: Record<string, unknown>;
  pendingChangePolicy: Record<string, unknown>;
  attentionPolicy: Record<string, unknown>;
  softwareVersion: string;
}

export interface AiReleaseRecord {
  id: string;
  workspace: string;
  versionNumber: number;
  name: string;
  description: string;
  status: AiReleaseStatus;
  config: AiReleaseConfigSnapshot;
  parentReleaseId?: string;
  createdBy: string;
  createdAt: number;
  promotedAt?: number;
  rolledBackAt?: number;
}

export interface ReplayTolerance {
  /** Maximum permitted drop in routing/structured exactness accuracy (e.g. 0.02 = 2 percentage points). */
  maxAccuracyDrop: number;
  /** Maximum permitted drop in writing rubric score (0..1 scale). */
  maxRubricDrop: number;
  /** Maximum permitted drop in process outcome pass rate (0..1 scale). */
  maxOutcomeDrop: number;
  /** Minimum pairwise win+tie rate against baseline (0..1 scale). */
  minPairwiseWinOrTieRate: number;
}

export const DEFAULT_REPLAY_TOLERANCE: ReplayTolerance = {
  maxAccuracyDrop: 0.02,
  maxRubricDrop: 0.05,
  maxOutcomeDrop: 0.02,
  minPairwiseWinOrTieRate: 0.45,
};

export interface ReplayProcessScores {
  processSlug: string;
  caseCount: number;
  baselineExactAccuracy: number;
  candidateExactAccuracy: number;
  baselineRubricScore: number;
  candidateRubricScore: number;
  baselineOutcomeRate: number;
  candidateOutcomeRate: number;
  candidateWins: number;
  baselineWins: number;
  ties: number;
  passed: boolean;
  failureReasons: string[];
}

export interface ReplayFailingCase {
  caseId: string;
  source: "captured" | "simulated";
  processSlug: string;
  baselineOutput: string;
  candidateOutput: string;
  expectedSummary: string;
  reason: string;
  diff: string;
}

export interface ReleaseReplayScores {
  overallBaselineAccuracy: number;
  overallCandidateAccuracy: number;
  overallBaselineRubric: number;
  overallCandidateRubric: number;
  overallBaselineOutcome: number;
  overallCandidateOutcome: number;
  candidateWins: number;
  baselineWins: number;
  ties: number;
  /** Hard sandbox invariant: recorded count of intercepted side-effect attempts (zero real executions). */
  interceptedSideEffects: number;
  realSideEffectsExecuted: 0;
  capturedCasesCount: number;
  simulatedCasesCount: number;
  /** Number of accepted user feedback evaluation cases checked for non-regression (BP69 X.4). */
  feedbackEvalCasesCount?: number;
  /** Any accepted user feedback evaluation cases where the candidate release regressed (BP69 X.4). */
  feedbackEvalRegressions?: ReplayFailingCase[];
  byProcess: ReplayProcessScores[];
}

export interface ReleaseReplayRecord {
  id: string;
  workspace: string;
  releaseId: string;
  baselineReleaseId?: string;
  status: "running" | "passed" | "failed";
  budgetEstimateUsd: number;
  actualCostUsd: number;
  caseCount: number;
  tolerance: ReplayTolerance;
  scores: ReleaseReplayScores;
  failingCases: ReplayFailingCase[];
  passed: boolean;
  ranBy: string;
  ranAt: number;
}

export interface RolloutGuardrails {
  processSlug?: string;
  // All 6 M.2 process outcome metrics
  minFirstPassYield?: number;
  maxCycleTimeMs?: number;
  maxOverdueShare?: number;
  maxCostPerCaseUsd?: number;
  minSatisfactionScore?: number;
  minCasesPerPersonPerWeek?: number;
  // All 6 K.9 attention metrics
  maxAttentionP0PerPersonPerDay?: number;
  maxDiscardRate?: number;
  maxTimeToDecisionMs?: number;
  minCardConfirmRate?: number;
  maxEscalationRate?: number;
  minDetailOpenRate?: number;
  // BP69 Requirement X.4/M.5 user feedback guardrail
  maxBadFeedbackRate?: number;
}

export interface ReleaseAbConfig {
  baselineRate: number;
  minimumDetectableEffect: number;
  alpha: number;
  power: number;
  minSampleSizePerArm: number;
  /** Deterministic arm ratios summing to 100 (e.g. 50/50). */
  candidatePercent: number;
  /** Optional explicit arm overrides keyed by arm name (`baseline` vs `candidate`). */
  armAssignments?: Record<string, "baseline" | "candidate">;
  /** Observed outcomes per arm for winner evaluation. */
  observations?: {
    baselineTrials: number;
    baselineSuccesses: number;
    candidateTrials: number;
    candidateSuccesses: number;
  };
}

export interface ReleaseRolloutRecord {
  id: string;
  workspace: string;
  releaseId: string;
  mode: ReleaseRolloutMode;
  departmentIds: string[];
  abConfig?: ReleaseAbConfig;
  guardrails: RolloutGuardrails;
  status: ReleaseRolloutStatus;
  breachReason?: string;
  startedBy: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * Automatic call trace (M.6). Intentionally contains NO `userId` column or filter (Part L.6):
 * traces explain process measure shifts and specialist task performance, never individual evaluation.
 */
export interface ModelCallTraceRecord {
  id: string;
  workspace: string;
  useId: string;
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
  status: "done" | "failed" | "fallback_done" | "degraded_rules_only";
  fallbackUsed: boolean;
  redactedIo?: {
    promptSummary?: string;
    outputSummary?: string;
    placeholders?: Record<string, number>;
    redacted: boolean;
  };
  createdAt: number;
}

export interface TaskBindingConstraints {
  privateOnly?: boolean;
  costCeilingUsd?: number;
  latencyCeilingMs?: number;
  minConfidence?: number;
}

export interface ModelTaskCard {
  id: string;
  workspace: string;
  useId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  metricName: string;
  evalReleaseId?: string;
  ownerUserId?: string;
  overrideConnectionId?: string;
  overrideModelId?: string;
  fallbackConnectionId?: string;
  fallbackModelId?: string;
  constraints: TaskBindingConstraints;
  createdAt: number;
  updatedAt: number;
}

export interface ProcessSlo {
  maxCycleTimeMs?: number;
  minFirstPassYield?: number;
  maxOverdueShare?: number;
  maxCostPerCaseUsd?: number;
  minSatisfactionScore?: number;
}

export interface ProcessStepDefinition {
  id: string;
  name: string;
  app: string;
  role?: string;
  aiTaskId?: string;
  avgDurationMs?: number;
  avgModelCostUsd?: number;
  qualityScore?: number;
  transitionsTo: string[];
}

export interface ProcessCatalogEntry {
  id: string;
  workspace: string;
  slug: string;
  name: string;
  sourceKind: ProcessSourceKind;
  sourceRefId?: string;
  slo: ProcessSlo;
  steps: ProcessStepDefinition[];
  metricsCache?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface ProcessInstanceRecord {
  id: string;
  workspace: string;
  correlationId: string;
  processId: string;
  departmentId?: string;
  /** Used strictly for headcount computation and S.1 suppression; never returned per person. */
  participantCount?: number;
  startedAt: number;
  completedAt?: number;
  dueAt?: number;
  reworkCount: number;
  modelCostUsd: number;
  satisfactionScore?: number;
  outcome: ProcessOutcome;
  stepDurationsMs?: Record<string, number>;
}

export interface ProcessOutcomeMetrics {
  cycleTimeMs: number;
  firstPassYield: number;
  overdueShare: number;
  casesPerPersonPerWeek: number;
  costPerCaseUsd: number;
  satisfactionScore: number | null;
  totalCases: number;
  completedCases: number;
}

export interface LearningProposalRecord {
  id: string;
  workspace: string;
  kind: LearningProposalKind;
  targetScope: LearningProposalScope;
  targetUserId?: string;
  patternKey: string;
  title: string;
  description: string;
  draftPayload: Record<string, unknown>;
  evidenceCount: number;
  status: LearningProposalStatus;
  decidedBy?: string;
  decidedAt?: number;
  createdAt: number;
}

export interface LearningConsentAckRecord {
  workspace: string;
  departmentId: string;
  acknowledgedBy: string;
  euWorksCouncilConfirmed: boolean;
  jpAppiNoticeConfirmed: boolean;
  acknowledgedAt: number;
}

export interface TrainedAssetRecord {
  id: string;
  workspace: string;
  name: string;
  baseModel: string;
  baseLicense: string;
  sensitivityLabelId: string;
  encryptedRef: string;
  status: TrainedAssetStatus;
  registeredBy: string;
  evaluatedBy?: string;
  evaluatedAt?: number;
  evaluationRef?: string;
  promotedBy?: string;
  retiredBy?: string;
  createdAt: number;
}

/** Public-facing trained asset summary with encryptedRef redacted (disclosed only via audited models.asset.export). */
export type TrainedAssetSummary = Omit<TrainedAssetRecord, "encryptedRef"> & { hasEncryptedRef: boolean };

export interface TaskReadinessCard {
  taskId: string;
  taskName: string;
  useId: string;
  confirmedSamples?: number;
  preferencePairs?: number;
  suppressed?: boolean;
  minimumGroupSize?: number;
  message?: string;
  monthlyModelCostUsd: number;
  estimatedSpecialistMonthlyCostUsd: number;
  estimatedMonthlySavingUsd: number;
  estimatedSpecialistQuality: number;
  currentQuality: number;
  recommendation: "keep_fast_loop" | "ready_to_train";
  rationale: string;
}

export interface ConfigDiffEntry {
  section: keyof AiReleaseConfigSnapshot;
  key: string;
  change: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}

/** Computes a deterministic structural diff between two AI configuration release snapshots (M.3). */
export function diffReleaseConfigs(
  baseline: AiReleaseConfigSnapshot,
  candidate: AiReleaseConfigSnapshot,
): ConfigDiffEntry[] {
  const diffs: ConfigDiffEntry[] = [];
  if (baseline.softwareVersion !== candidate.softwareVersion) {
    diffs.push({
      section: "softwareVersion",
      key: "softwareVersion",
      change: "changed",
      before: baseline.softwareVersion,
      after: candidate.softwareVersion,
    });
  }
  const mapSections = [
    "roles",
    "useOverrides",
    "taskOverrides",
    "skills",
    "prompts",
    "secretaryRules",
    "pendingChangePolicy",
    "attentionPolicy",
  ] as const;
  for (const section of mapSections) {
    const left = (baseline[section] ?? {}) as Record<string, unknown>;
    const right = (candidate[section] ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      const hasLeft = Object.hasOwn(left, key);
      const hasRight = Object.hasOwn(right, key);
      if (!hasLeft && hasRight) {
        diffs.push({ section, key, change: "added", after: right[key] });
      } else if (hasLeft && !hasRight) {
        diffs.push({ section, key, change: "removed", before: left[key] });
      } else if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) {
        diffs.push({ section, key, change: "changed", before: left[key], after: right[key] });
      }
    }
  }
  return diffs;
}

/**
 * Two-proportion power sample-size calculation (per arm) for M.5 advanced A/B rollouts:
 *   n = ceil( (z_{1-alpha/2} * sqrt(2*pBar*(1-pBar)) + z_{power} * sqrt(p1*(1-p1) + p2*(1-p2)))^2 / (p2 - p1)^2 )
 * Defaults: alpha = 0.05 (two-sided, z = 1.96), power = 0.80 (z = 0.8416).
 */
export function computeAbMinSampleSizePerArm(
  baselineRate: number,
  minimumDetectableEffect: number,
  alpha = 0.05,
  power = 0.8,
): number {
  const p1 = Math.min(0.99, Math.max(0.01, baselineRate));
  const delta = Math.max(0.01, Math.min(0.5, Math.abs(minimumDetectableEffect)));
  const p2 = Math.min(0.99, Math.max(0.01, p1 + delta <= 0.99 ? p1 + delta : p1 - delta));
  const zAlpha = alpha <= 0.01 ? 2.5758 : alpha <= 0.05 ? 1.96 : 1.6449;
  const zBeta = power >= 0.9 ? 1.2816 : power >= 0.8 ? 0.8416 : 0.5244;
  const pBar = (p1 + p2) / 2;
  const numerator = Math.pow(
    zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) + zBeta * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2)),
    2,
  );
  const diffSq = Math.pow(p2 - p1, 2);
  return Math.max(30, Math.ceil(numerator / diffSq));
}

/** Evaluates an A/B rollout and strictly refuses to call a winner before both arms reach `minSampleSizePerArm` (M.5). */
export function evaluateAbExperiment(config: ReleaseAbConfig): {
  readyToCallWinner: boolean;
  minSampleSizePerArm: number;
  baselineTrials: number;
  candidateTrials: number;
  baselineRate: number;
  candidateRate: number;
  winner: "candidate" | "baseline" | "inconclusive";
  reason: string;
} {
  const minSampleSizePerArm = Math.max(
    30,
    config.minSampleSizePerArm || computeAbMinSampleSizePerArm(config.baselineRate, config.minimumDetectableEffect, config.alpha, config.power),
  );
  const rawObs = config.observations ?? { baselineTrials: 0, baselineSuccesses: 0, candidateTrials: 0, candidateSuccesses: 0 };
  const obs = {
    baselineTrials: Math.max(0, Math.floor(rawObs.baselineTrials)),
    baselineSuccesses: Math.min(Math.max(0, Math.floor(rawObs.baselineTrials)), Math.max(0, Math.floor(rawObs.baselineSuccesses))),
    candidateTrials: Math.max(0, Math.floor(rawObs.candidateTrials)),
    candidateSuccesses: Math.min(Math.max(0, Math.floor(rawObs.candidateTrials)), Math.max(0, Math.floor(rawObs.candidateSuccesses))),
  };
  const baselineRate = obs.baselineTrials > 0 ? obs.baselineSuccesses / obs.baselineTrials : 0;
  const candidateRate = obs.candidateTrials > 0 ? obs.candidateSuccesses / obs.candidateTrials : 0;

  if (obs.baselineTrials < minSampleSizePerArm || obs.candidateTrials < minSampleSizePerArm) {
    return {
      readyToCallWinner: false,
      minSampleSizePerArm,
      baselineTrials: obs.baselineTrials,
      candidateTrials: obs.candidateTrials,
      baselineRate: Math.round(baselineRate * 10000) / 10000,
      candidateRate: Math.round(candidateRate * 10000) / 10000,
      winner: "inconclusive",
      reason: `Minimum sample size not reached: requires at least ${minSampleSizePerArm} observations per arm (baseline: ${obs.baselineTrials}, candidate: ${obs.candidateTrials}).`,
    };
  }

  const pooled = Math.min(1, Math.max(0, (obs.baselineSuccesses + obs.candidateSuccesses) / (obs.baselineTrials + obs.candidateTrials)));
  const variance = Math.max(0, pooled * (1 - pooled) * (1 / obs.baselineTrials + 1 / obs.candidateTrials));
  const se = Math.sqrt(variance);
  const z = se > 0 ? (candidateRate - baselineRate) / se : 0;
  const zCrit = config.alpha <= 0.01 ? 2.5758 : config.alpha <= 0.05 ? 1.96 : 1.6449;
  if (Math.abs(z) < zCrit) {
    return {
      readyToCallWinner: true,
      minSampleSizePerArm,
      baselineTrials: obs.baselineTrials,
      candidateTrials: obs.candidateTrials,
      baselineRate: Math.round(baselineRate * 10000) / 10000,
      candidateRate: Math.round(candidateRate * 10000) / 10000,
      winner: "inconclusive",
      reason: `Difference is not statistically significant at alpha=${config.alpha} (z=${z.toFixed(2)}).`,
    };
  }
  const winner = z > 0 ? "candidate" : "baseline";
  return {
    readyToCallWinner: true,
    minSampleSizePerArm,
    baselineTrials: obs.baselineTrials,
    candidateTrials: obs.candidateTrials,
    baselineRate: Math.round(baselineRate * 10000) / 10000,
    candidateRate: Math.round(candidateRate * 10000) / 10000,
    winner,
    reason: `${winner === "candidate" ? "Candidate" : "Baseline"} wins with statistical significance (z=${z.toFixed(2)}, threshold=${zCrit}).`,
  };
}

/**
 * ADR 0019 + Part L.7 base model license check:
 * - Preferred permissive licenses: Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC
 * - Strictly refused: non-commercial, source-available, GPL, AGPL, LGPL, SSPL, BUSL, CC-BY-NC, proprietary/restricted.
 */
const ALLOWED_BASE_MODEL_LICENSES = new Set([
  "apache-2.0",
  "mit",
  "bsd-2-clause",
  "bsd-3-clause",
  "isc",
  "cc0-1.0",
]);

const FORBIDDEN_LICENSE_TOKENS = [
  "non-commercial",
  "noncommercial",
  "nc",
  "gpl",
  "agpl",
  "lgpl",
  "sspl",
  "busl",
  "source-available",
  "research-only",
  "restricted",
  "proprietary",
];

export function validateBaseModelLicense(license: string): {
  allowed: boolean;
  preferred: boolean;
  normalized: string;
  reason?: string;
} {
  const normalized = license.trim().toLowerCase();
  if (!normalized) {
    return { allowed: false, preferred: false, normalized: "", reason: "Base model license identifier is required (L.7 / ADR 0019)." };
  }
  if (ALLOWED_BASE_MODEL_LICENSES.has(normalized)) {
    return {
      allowed: true,
      preferred: normalized === "apache-2.0" || normalized === "mit",
      normalized,
    };
  }
  for (const token of FORBIDDEN_LICENSE_TOKENS) {
    if (normalized === token || normalized.includes(token)) {
      return {
        allowed: false,
        preferred: false,
        normalized,
        reason: `License "${license}" violates ADR 0019 / Part L.7: base models must allow commercial use and fine-tuning without GPL/AGPL/LGPL or non-commercial restrictions (prefer Apache-2.0 or MIT).`,
      };
    }
  }
  return {
    allowed: false,
    preferred: false,
    normalized,
    reason: `License "${license}" is not on the approved commercial fine-tuning license list (Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC) under ADR 0019 / Part L.7.`,
  };
}

/** All Part M & Part L event definitions (strictly lowercase dot-separated per EVENT_TYPE). */
export const processOpsEvents: EventDefinition[] = [
  {
    type: "models.release.proposed",
    version: 1,
    resource: "models.release",
    description: "An administrator proposed a new AI configuration release snapshot (roles, overrides, skills, prompts, and policies).",
    data: {
      type: "object",
      required: ["releaseId", "versionNumber", "name"],
      properties: {
        releaseId: { type: "string" },
        versionNumber: { type: "integer" },
        name: { type: "string" },
        parentReleaseId: { type: "string" },
      },
    },
  },
  {
    type: "models.release.replayed",
    version: 1,
    resource: "models.release",
    description: "An isolated sandbox replay completed for a candidate AI configuration release against captured and simulated company cases.",
    data: {
      type: "object",
      required: ["releaseId", "replayId", "passed", "caseCount"],
      properties: {
        releaseId: { type: "string" },
        replayId: { type: "string" },
        passed: { type: "boolean" },
        caseCount: { type: "integer" },
        actualCostUsd: { type: "number" },
      },
    },
  },
  {
    type: "models.release.rolledout",
    version: 1,
    resource: "models.release",
    description: "A replay-passed AI configuration release started rolling out to selected departments or an A/B experiment.",
    data: {
      type: "object",
      required: ["releaseId", "rolloutId", "mode", "departmentIds"],
      properties: {
        releaseId: { type: "string" },
        rolloutId: { type: "string" },
        mode: { enum: [...RELEASE_ROLLOUT_MODES] },
        departmentIds: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    type: "models.release.promoted",
    version: 1,
    resource: "models.release",
    description: "An administrator holding models.release.promote promoted an AI configuration release to the entire organization.",
    data: {
      type: "object",
      required: ["releaseId", "versionNumber"],
      properties: {
        releaseId: { type: "string" },
        versionNumber: { type: "integer" },
        previousReleaseId: { type: "string" },
      },
    },
  },
  {
    type: "models.release.rolledback",
    version: 1,
    resource: "models.release",
    description: "An AI configuration release or department rollout was rolled back in one step, manually or automatically by a guardrail breach.",
    data: {
      type: "object",
      required: ["releaseId", "automatic"],
      properties: {
        releaseId: { type: "string" },
        rolloutId: { type: "string" },
        restoredReleaseId: { type: "string" },
        automatic: { type: "boolean" },
        reason: { type: "string" },
      },
    },
  },
  {
    type: "models.process.updated",
    version: 1,
    resource: "models.process",
    description: "A business process catalog entry was discovered, registered, or had its SLO thresholds updated.",
    data: {
      type: "object",
      required: ["processId", "slug", "action"],
      properties: {
        processId: { type: "string" },
        slug: { type: "string" },
        action: { enum: ["discovered", "registered", "slo_updated"] },
      },
    },
  },
  {
    type: "models.task.updated",
    version: 1,
    resource: "models.task",
    description: "A model task card or specialist override under a declared use was created, updated, or deleted.",
    data: {
      type: "object",
      required: ["taskId", "useId", "action"],
      properties: {
        taskId: { type: "string" },
        useId: { type: "string" },
        action: { enum: ["upserted", "deleted"] },
      },
    },
  },
  {
    type: "models.learning.proposal.changed",
    version: 1,
    resource: "models.learning",
    description: "A fast-loop skill or flow proposal was detected from confirmed work or accepted/declined by its recipient.",
    data: {
      type: "object",
      required: ["proposalId", "kind", "targetScope", "status"],
      properties: {
        proposalId: { type: "string" },
        kind: { enum: [...LEARNING_PROPOSAL_KINDS] },
        targetScope: { enum: [...LEARNING_PROPOSAL_SCOPES] },
        status: { enum: [...LEARNING_PROPOSAL_STATUSES] },
      },
    },
  },
  {
    type: "models.asset.changed",
    version: 1,
    resource: "models.asset",
    description: "An organization-owned trained specialist model asset was registered, evaluated, promoted, exported, or retired.",
    data: {
      type: "object",
      required: ["assetId", "action", "status"],
      properties: {
        assetId: { type: "string" },
        action: { enum: ["registered", "evaluated", "promoted", "exported", "retired"] },
        status: { enum: [...TRAINED_ASSET_STATUSES] },
        passed: { type: "boolean" },
      },
    },
  },
  {
    type: "models.provider.degraded",
    version: 1,
    resource: "models.use",
    description: "All configured model providers for a declared use failed and the workspace degraded cleanly to rules-only mode (M.8).",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["useId", "reason", "degradedTo"],
      properties: {
        useId: { type: "string", description: "Declared model use that degraded." },
        reason: { type: "string", description: "Provider failure reason." },
        degradedTo: { enum: ["rules_only"], description: "Fallback operating mode." },
      },
    },
  },
];
