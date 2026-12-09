import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { LearningPolicyScope } from "@open-workspace/core/learning";
import { administers } from "@open-workspace/core/organization";
import {
  canProduceLearningLabel,
  getN6LabelWeight,
  MODELS_OUTCOME_LABEL_CAPABILITIES,
  N6_LABEL_WEIGHT_TABLE,
  n6LabelWeightEntrySchema,
  type AttributedBusinessOutcomeLabel,
  type OutsideGradedOutcomeRecord,
} from "@open-workspace/core/outcomes-stages";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { LearningCapturePort } from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { NO_MODEL_CONFIGURED_REASON } from "@open-workspace/server-core/models";
import {
  memoryCrossSystemOutcomes,
  type CrossSystemOutcomesRepository,
  type OutcomeLabelsPort,
} from "@open-workspace/server-core/outcomes-stages";
import { hasConfiguredModel } from "./calls.ts";
import type { LearningRepository } from "./learning-repository.ts";
import type { ProcessOpsRepository } from "./process-ops-repository.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * Part Y.9 (BP77; XSY-BP-009, XSY-BP-AT-02, XSY-BP-AT-07):
 * Business Outcomes as Highest-Weight Labels in N.6.
 *
 * - Extends the N.6 / BP69 label weight table so `"completed_in_business_terms"`
 *   ("completed in business terms, confirmed by the system of record") carries weight 100
 *   (`business_confirmed_highest`), strictly above human edits (`preference_pair`: 90) and
 *   human confirmations (`detail_confirm`: 80, `card_confirm`: 50).
 * - Attributes confirmed `completed_in_business_terms` outcomes back via `correlationId` (`Y.1`)
 *   to leading AI outputs (`ai_output_registry`), model call traces (`models_call_traces`),
 *   tasks, and decisions — even when confirmation arrives days or weeks later.
 * - Strictly enforces contributor opt-out & erasure (checking the leading AI output author in BOTH
 *   person-recorded and system/webhook branches), org/department `structureCapture` policy, `departmentId`
 *   attribution, workspace isolation, and true per-`(workspaceId, outcome.id)` idempotency.
 * - Strictly excludes `unknown` outcomes from learning captures, label attribution, BP54 training
 *   datasets, and L.5 evaluation sets.
 * - Gates `models.learning.outcomes.list` & `models.learning.outcomes.attribute` behind learning-admin
 *   privileges (`administrative: true`, `models.learning.manage`, audited).
 * - Honors Part P.3 (Without a model): when no model is configured, `attributeBusinessOutcome`
 *   cleanly becomes a no-op (`{ attributed: false, reason: "no_model_configured" }`), and
 *   `models.learning.outcomes.*` capabilities report `not_configured`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const adminChannels = ["http", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };

export interface OutcomeLabelsServiceOptions {
  modelsRepository: ModelsRepository;
  crossSystemOutcomes?: CrossSystemOutcomesRepository;
  processOpsRepository: ProcessOpsRepository;
  learningRepository: LearningRepository;
  capturePort: LearningCapturePort;
  adminPrivileges?: AdminPrivilegeService;
  memberships?: Memberships;
  aiFeedback?: () => AiFeedbackPort | undefined;
  now?: () => number;
}

export function createOutcomeLabelsService(options: OutcomeLabelsServiceOptions) {
  const {
    modelsRepository,
    processOpsRepository,
    learningRepository,
    adminPrivileges,
    memberships,
    aiFeedback,
  } = options;
  const crossOutcomes = options.crossSystemOutcomes ?? memoryCrossSystemOutcomes();
  const now = options.now ?? Date.now;

  const businessWeight = getN6LabelWeight("completed_in_business_terms");
  const attributionQueue = new Map<string, Promise<unknown>>();

  function serializeAttribution<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = attributionQueue.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const cleanup = next.finally(() => {
      if (attributionQueue.get(key) === cleanup) attributionQueue.delete(key);
    });
    attributionQueue.set(key, cleanup);
    return next;
  }

  async function hasLearningAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    if (context.role === "guest") return false;
    if (administers(context.role) || context.scopes.includes("admin")) return true;
    if (!adminPrivileges) return false;
    if (await adminPrivileges.isUnrestrictedAdmin(context)) return true;
    const scope = await adminPrivileges.scopeForPrivileges(context, ["models.learning.manage"]);
    return scope?.mode === "organization";
  }

  async function requireLearningAdmin(context: ExecutionContext): Promise<void> {
    if (!(await hasLearningAdmin(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Only the organization's administrators or delegated models.learning.manage holders manage learning outcome labels.",
      );
    }
  }

  /**
   * Resolves effective `structureCapture` policy and primary department for `(workspace, userId, app)`
   * mirroring `modules/models/server/learning.ts:633-659`.
   */
  async function resolveEffectiveStructurePolicy(
    workspace: string,
    userId: string | undefined,
    app: string,
  ): Promise<{ structureCapture: boolean; primaryDepartmentId?: string }> {
    const policies = await learningRepository.listPolicies(workspace);
    const chain = userId
      ? ((await memberships?.departmentChain?.(workspace, { user: userId }).catch(() => [])) ?? [])
      : [];
    const primaryDepartmentId = chain.length ? chain[chain.length - 1] : undefined;

    let structureCapture = true;
    const apply = (scopeType: LearningPolicyScope, scopeId: string, appKey: string) => {
      const match = policies.find((p) => p.scopeType === scopeType && p.scopeId === scopeId && p.app === appKey);
      if (!match) return;
      structureCapture = match.structureCapture;
    };

    apply("organization", "", "*");
    if (app !== "*") apply("organization", "", app);
    for (const deptId of chain) {
      apply("department", deptId, "*");
      if (app !== "*") apply("department", deptId, app);
    }

    return { structureCapture, primaryDepartmentId };
  }

  async function resolveCorrelationTargets(
    workspaceId: string,
    outcome: OutsideGradedOutcomeRecord,
  ): Promise<{
    aiOutputIds: string[];
    traceIds: string[];
    taskIds: string[];
    decisionId?: string;
    primaryModelId?: string;
    primaryUserId?: string;
    earliestLeadingMs?: number;
  }> {
    const [outputs, traces, stages] = await Promise.all([
      aiFeedback?.()?.listOutputsByCorrelation
        ? aiFeedback()!.listOutputsByCorrelation!(workspaceId, outcome.correlationId).catch(() => [])
        : Promise.resolve([]),
      processOpsRepository.listCallTraces(workspaceId, { correlationId: outcome.correlationId, limit: 200 }).catch(() => []),
      crossOutcomes.listStageTimings(workspaceId, { correlationId: outcome.correlationId, limit: 500 }).catch(() => []),
    ]);

    const aiOutputIds = new Set<string>();
    if (outcome.aiOutputId) aiOutputIds.add(outcome.aiOutputId);
    for (const out of outputs) aiOutputIds.add(out.outputId);

    const traceIds = new Set<string>();
    for (const tr of traces) traceIds.add(tr.id);

    const taskIds = new Set<string>();
    if (outcome.taskId) taskIds.add(outcome.taskId);
    for (const out of outputs) if (out.taskId) taskIds.add(out.taskId);
    for (const tr of traces) if (tr.taskId) taskIds.add(tr.taskId);
    for (const st of stages) if (st.taskId) taskIds.add(st.taskId);

    const decisionId = outcome.decisionId ?? stages.find((st) => st.decisionId)?.decisionId;
    const primaryModelId = outputs.find((o) => o.modelId)?.modelId ?? traces.find((t) => t.modelId)?.modelId;
    const primaryUserId = outputs.find((o) => o.recipientUserId)?.recipientUserId;

    const leadingTimestamps: number[] = [];
    for (const out of outputs) leadingTimestamps.push(out.createdAt);
    for (const tr of traces) leadingTimestamps.push(tr.createdAt);
    for (const st of stages) leadingTimestamps.push(st.startedAt);

    const earliestLeadingMs = leadingTimestamps.length > 0 ? Math.min(...leadingTimestamps) : undefined;
    return {
      aiOutputIds: [...aiOutputIds],
      traceIds: [...traceIds],
      taskIds: [...taskIds],
      ...(decisionId ? { decisionId } : {}),
      ...(primaryModelId ? { primaryModelId } : {}),
      ...(primaryUserId ? { primaryUserId } : {}),
      ...(earliestLeadingMs !== undefined ? { earliestLeadingMs } : {}),
    };
  }

  async function attributeBusinessOutcome(
    context: ExecutionContext,
    outcome: OutsideGradedOutcomeRecord,
  ): Promise<{ attributed: boolean; label?: AttributedBusinessOutcomeLabel; reason?: string }> {
    // Finding #14: Strict workspace boundary guard!
    if (outcome.workspaceId !== context.workspace) {
      throw new WorkspaceError("forbidden", "Cannot attribute an outcome belonging to another workspace.");
    }

    // Strict Y.3 / Y.9 invariant: `unknown` outcomes (and non-business-confirmed grades) NEVER become learning labels!
    if (!canProduceLearningLabel(outcome.gradedOutcome)) {
      return {
        attributed: false,
        reason: outcome.gradedOutcome === "unknown"
          ? "unknown_outcome_excluded"
          : "outcome_not_business_confirmed",
      };
    }

    // Strict Part P.3 invariant: cleanly no-op when no AI model is configured.
    if (!(await hasConfiguredModel(modelsRepository, context.workspace))) {
      return { attributed: false, reason: "no_model_configured" };
    }

    return serializeAttribution(`${context.workspace}:${outcome.id}`, async () => {
      const targets = await resolveCorrelationTargets(context.workspace, outcome);
      const confirmationTimeMs = Math.max(outcome.validFrom, outcome.recordedAt);
      const lagDays = targets.earliestLeadingMs !== undefined && confirmationTimeMs >= targets.earliestLeadingMs
        ? Number(((confirmationTimeMs - targets.earliestLeadingMs) / DAY_MS).toFixed(2))
        : 0;

      // Determine the contributor whose AI output led to this business outcome (or the recording person if none).
      const contributorUserId = targets.primaryUserId
        ?? (context.actor.kind === "person" && context.role !== "guest" ? context.actor.id : undefined);

      // Finding #8a: Check erasure & opt-out for `targets.primaryUserId` in BOTH person and system/webhook branches
      // (and also for the recording person when no distinct primaryUserId exists)!
      const usersToCheck = new Set<string>();
      if (targets.primaryUserId) usersToCheck.add(targets.primaryUserId);
      else if (contributorUserId) usersToCheck.add(contributorUserId);

      for (const uid of usersToCheck) {
        const [erased, optOut] = await Promise.all([
          learningRepository.isUserErased(context.workspace, uid),
          learningRepository.getOptOut(context.workspace, uid),
        ]);
        if (erased) {
          return { attributed: false, reason: "contributor_erased" };
        }
        if (optOut?.structureOptOut) {
          return { attributed: false, reason: "contributor_opted_out" };
        }
      }

      // Finding #8b: Enforce org + department-chain `structureCapture` policy and resolve `departmentId`!
      const effectivePolicy = await resolveEffectiveStructurePolicy(
        context.workspace,
        contributorUserId,
        "automation",
      );
      if (!effectivePolicy.structureCapture) {
        return { attributed: false, reason: "capture_disabled_by_policy" };
      }

      const outcomeTag = `outcome:${outcome.id}`;
      const objectTypes = [
        "BusinessOutcome",
        "label:completed_in_business_terms",
        `label_weight:${businessWeight.tier}`,
        `weight_score:${businessWeight.numericWeight}`,
        `correlation:${outcome.correlationId}`,
        outcomeTag,
        ...(targets.decisionId ? [`decision:${targets.decisionId}`] : []),
        ...targets.aiOutputIds.map((id) => `ai_output:${id}`),
      ];

      const capabilityIds = [
        "automation.outcomes.record",
        ...targets.taskIds,
      ];

      // Finding #8c: True idempotency per `(workspaceId, outcome.id)` — reuse existing capture instead of duplicating!
      const existingCaptures = await learningRepository.listCaptures(context.workspace, { app: "automation", limit: 2000 });
      const existingForOutcome = existingCaptures.filter((c) =>
        c.objectTypes.includes("label:completed_in_business_terms")
        && c.objectTypes.includes(outcomeTag),
      );

      const captureIds: string[] = existingForOutcome.map((c) => c.id);

      if (captureIds.length === 0 && contributorUserId) {
        // Trusted internal write (never goes through caller-facing models.learning.capture.record so
        // reserved label prefixes cannot be spoofed by external callers).
        const capId = randomUUID();
        await learningRepository.addCapture({
          id: capId,
          workspace: context.workspace,
          kind: "ai_outcome",
          app: "automation",
          userId: contributorUserId,
          ...(effectivePolicy.primaryDepartmentId ? { departmentId: effectivePolicy.primaryDepartmentId } : {}),
          captureMode: "structure_only",
          outcome: "accepted",
          ...(targets.primaryModelId ? { modelId: targets.primaryModelId } : {}),
          capabilityIds,
          objectTypes,
          approvals: [],
          timings: {
            startedAt: targets.earliestLeadingMs ?? outcome.validFrom,
            endedAt: confirmationTimeMs,
            durationMs: Math.max(0, confirmationTimeMs - (targets.earliestLeadingMs ?? outcome.validFrom)),
          },
          audience: "org_wide",
          sourceResourceType: targets.decisionId ? "decisions.decision" : "automation.outcome",
          sourceResourceId: targets.decisionId ?? outcome.id,
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: now(),
        });
        captureIds.push(capId);
      }

      const label: AttributedBusinessOutcomeLabel = {
        outcomeId: outcome.id,
        workspaceId: context.workspace,
        correlationId: outcome.correlationId,
        ...(targets.decisionId ? { decisionId: targets.decisionId } : {}),
        connectionId: outcome.connectionId,
        operationId: outcome.operationId,
        gradedOutcome: "completed_in_business_terms",
        signalKind: "completed_in_business_terms",
        weightTier: "business_confirmed_highest",
        numericWeight: businessWeight.numericWeight,
        attributedAiOutputIds: targets.aiOutputIds,
        attributedTraceIds: targets.traceIds,
        attributedTaskIds: targets.taskIds,
        captureIds,
        validFrom: new Date(outcome.validFrom).toISOString(),
        recordedAt: new Date(outcome.recordedAt).toISOString(),
        lagDays,
      };

      return { attributed: true, label };
    });
  }

  async function listAttributedLabels(
    workspaceId: string,
    filter: { correlationId?: string; decisionId?: string; aiOutputId?: string; limit?: number } = {},
  ): Promise<AttributedBusinessOutcomeLabel[]> {
    // Strictly query ONLY `completed_in_business_terms` outcomes — `unknown` is NEVER admitted!
    const outcomes = await crossOutcomes.listGradedOutcomes(workspaceId, {
      ...(filter.correlationId ? { correlationId: filter.correlationId } : {}),
      ...(filter.decisionId ? { decisionId: filter.decisionId } : {}),
      gradedOutcome: "completed_in_business_terms",
      includeSuperseded: false,
      limit: filter.limit ?? 200,
    });

    const captures = await learningRepository.listCaptures(workspaceId, { app: "automation", limit: 2000 }).catch(() => []);
    const results: AttributedBusinessOutcomeLabel[] = [];

    for (const outcome of outcomes) {
      const targets = await resolveCorrelationTargets(workspaceId, outcome);
      if (filter.aiOutputId && !targets.aiOutputIds.includes(filter.aiOutputId)) {
        continue;
      }
      const outcomeTag = `outcome:${outcome.id}`;
      const corrTag = `correlation:${outcome.correlationId}`;
      const matchedCaptureIds = captures
        .filter((c) => {
          if (!c.objectTypes.includes("label:completed_in_business_terms")) return false;
          const hasOutcomeTag = c.objectTypes.some((t) => t.startsWith("outcome:"));
          return hasOutcomeTag ? c.objectTypes.includes(outcomeTag) : c.objectTypes.includes(corrTag);
        })
        .map((c) => c.id);

      const confirmationTimeMs = Math.max(outcome.validFrom, outcome.recordedAt);
      const lagDays = targets.earliestLeadingMs !== undefined && confirmationTimeMs >= targets.earliestLeadingMs
        ? Number(((confirmationTimeMs - targets.earliestLeadingMs) / DAY_MS).toFixed(2))
        : 0;

      results.push({
        outcomeId: outcome.id,
        workspaceId,
        correlationId: outcome.correlationId,
        ...(targets.decisionId ? { decisionId: targets.decisionId } : {}),
        connectionId: outcome.connectionId,
        operationId: outcome.operationId,
        gradedOutcome: "completed_in_business_terms",
        signalKind: "completed_in_business_terms",
        weightTier: "business_confirmed_highest",
        numericWeight: businessWeight.numericWeight,
        attributedAiOutputIds: targets.aiOutputIds,
        attributedTraceIds: targets.traceIds,
        attributedTaskIds: targets.taskIds,
        captureIds: matchedCaptureIds,
        validFrom: new Date(outcome.validFrom).toISOString(),
        recordedAt: new Date(outcome.recordedAt).toISOString(),
        lagDays,
      });
    }

    return results;
  }

  const port: OutcomeLabelsPort = {
    weightTable: () => N6_LABEL_WEIGHT_TABLE,
    attributeBusinessOutcome,
    listAttributedLabels,
  };

  const attributedLabelSchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [
      "outcomeId",
      "workspaceId",
      "correlationId",
      "connectionId",
      "operationId",
      "gradedOutcome",
      "signalKind",
      "weightTier",
      "numericWeight",
      "attributedAiOutputIds",
      "attributedTraceIds",
      "attributedTaskIds",
      "captureIds",
      "validFrom",
      "recordedAt",
      "lagDays",
    ],
    properties: {
      outcomeId: nonempty,
      workspaceId: nonempty,
      correlationId: nonempty,
      decisionId: nonempty,
      connectionId: nonempty,
      operationId: nonempty,
      gradedOutcome: { const: "completed_in_business_terms" },
      signalKind: { const: "completed_in_business_terms" },
      weightTier: { const: "business_confirmed_highest" },
      numericWeight: { type: "number", minimum: 0 },
      attributedAiOutputIds: { type: "array", items: nonempty },
      attributedTraceIds: { type: "array", items: nonempty },
      attributedTaskIds: { type: "array", items: nonempty },
      captureIds: { type: "array", items: nonempty },
      validFrom: nonempty,
      recordedAt: nonempty,
      lagDays: { type: "number", minimum: 0 },
    },
  };

  const cap = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: async (context) => {
      if (context.role === "guest") {
        return { state: "unsupported", reason: "Guests cannot access organization AI learning labels." };
      }
      if (!(await hasConfiguredModel(modelsRepository, context.workspace))) {
        return { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON };
      }
      return { state: "ready" };
    },
    run: (async (input: Input, context: ExecutionContext) => {
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests cannot access organization AI learning labels.");
      }
      if (!(await hasConfiguredModel(modelsRepository, context.workspace))) {
        throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
      }
      return run(input, context);
    }) as Capability["run"],
  });

  const capabilities: Capability[] = [
    cap<Record<string, never>>({
      id: MODELS_OUTCOME_LABEL_CAPABILITIES.table,
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Returns the extended N.6 / Y.9 learning label weight table where completed_in_business_terms (confirmed by the system of record) sits strictly above human confirmation as the highest-weight signal while excluding unknown outcomes.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["highestSignalKind", "excludedGrades", "entries"],
        properties: {
          highestSignalKind: { const: "completed_in_business_terms" },
          excludedGrades: { type: "array", items: nonempty },
          entries: { type: "array", items: n6LabelWeightEntrySchema },
        },
      },
    }, async () => ({
      highestSignalKind: "completed_in_business_terms" as const,
      excludedGrades: ["unknown"],
      entries: [...N6_LABEL_WEIGHT_TABLE],
    })),

    cap<{ correlationId?: string; decisionId?: string; aiOutputId?: string; limit?: number }>({
      id: MODELS_OUTCOME_LABEL_CAPABILITIES.list,
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      audited: true,
      channels: [...adminChannels],
      leftOut: { mcp: administrationLeftOut.mcp },
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists highest-weight Y.9 business outcome labels attributed back via correlationId to leading AI outputs, model call traces, tasks, and decisions (even weeks later), strictly excluding unknown outcomes. Restricted to organization administrators and models.learning.manage holders.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          aiOutputId: { type: "string", minLength: 1, maxLength: 200 },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["labels"],
        properties: {
          labels: { type: "array", items: attributedLabelSchema },
        },
      },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return {
        labels: await listAttributedLabels(context.workspace, input),
      };
    }),

    cap<{ outcomeId?: string; correlationId?: string }>({
      id: MODELS_OUTCOME_LABEL_CAPABILITIES.attribute,
      version: 1,
      module: "models",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      audited: true,
      channels: [...adminChannels],
      leftOut: { mcp: administrationLeftOut.mcp },
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "models.learning" }],
      description: "Idempotently attributes a confirmed completed_in_business_terms outcome back via correlationId to its leading AI outputs, model call traces, tasks, and decision as the highest-weight N.6 label; refuses unknown or unconfirmed outcomes. Restricted to organization administrators and models.learning.manage holders.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          outcomeId: { type: "string", minLength: 1, maxLength: 200 },
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["attributed"],
        properties: {
          attributed: { type: "boolean" },
          reason: { type: "string" },
          label: attributedLabelSchema,
        },
      },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      let target: OutsideGradedOutcomeRecord | undefined;
      if (input.outcomeId) {
        target = await crossOutcomes.getGradedOutcome(context.workspace, input.outcomeId);
      } else if (input.correlationId) {
        const list = await crossOutcomes.listGradedOutcomes(context.workspace, {
          correlationId: input.correlationId,
          includeSuperseded: false,
          limit: 50,
        });
        target = list.find((o) => o.gradedOutcome === "completed_in_business_terms") ?? list[0];
      } else {
        throw new WorkspaceError("invalid_input", "Provide outcomeId or correlationId.");
      }
      if (!target) {
        throw new WorkspaceError("not_found", "Matching outside graded outcome was not found.");
      }
      if (target.gradedOutcome === "unknown") {
        throw new WorkspaceError("invalid_input", "Unknown graded outcomes are strictly excluded from N.6 learning labels and evaluation sets (Y.3 / Y.9).");
      }
      if (target.gradedOutcome !== "completed_in_business_terms") {
        throw new WorkspaceError("invalid_input", `Only completed_in_business_terms outcomes qualify for highest-weight business label attribution (got "${target.gradedOutcome}").`);
      }
      return attributeBusinessOutcome(context, target);
    }),
  ];

  return {
    port,
    capabilities,
  };
}
