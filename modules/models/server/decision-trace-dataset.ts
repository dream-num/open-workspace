import { createHash } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  classifyRecommendationAdoption,
  type EvidenceAssertion,
  type RecommendationAdoptionLabel,
} from "@open-workspace/core/decisions";
import type { LearningCapturePolicy, TrlMessage } from "@open-workspace/core/learning";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  DecisionTraceExportEvidenceEntry,
  DecisionTraceExportPort,
  DecisionTraceExportRecord,
} from "@open-workspace/server-core/decisions";
import { NO_MODEL_CONFIGURED_REASON } from "@open-workspace/server-core/models";
import { hasConfiguredModel } from "./calls.ts";
import { deidentifyText } from "./learning-deidentify.ts";
import type { LearningRepository } from "./learning-repository.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * BP76 / BP54 Follow-Up — Decision-Trace Dataset Export (Part Z.9, Z.17 E.13; DEC-BP-044, DEC-BP-113, DEC-AT-101, DEC-AT-110).
 *
 * Exports organization decision traces as Hugging Face TRL JSONL (SFT + DPO/ORPO preference pairs)
 * accompanied by MLCommons Croissant 1.0 + Croissant-RAI 1.0 JSON-LD metadata.
 *
 * HARD INVARIANTS:
 * 1. Model-configured gate (P.3): hidden / `not_configured` whenever no AI model is configured.
 * 2. Evidence assertion & lineage: every exported sample carries each evidence item's `assertion`
 *    (`stated` | `confirmed` | `inferred` | `rejected`) and `lineage` (`rootOriginId`, `wasDerivedFrom`,
 *    `sameSourceGroupId`). ONLY `stated`, `confirmed`, and outcome-confirmed evidence may serve as
 *    training targets — `inferred`-only evidence MUST NEVER serve as a training target.
 * 3. Option-version adoption (E.2 / DEC-AT-101): same `(optionId, optionVersion)` -> `"adopted"` (SFT);
 *    later version of same option -> `"modified_then_adopted"` exported as a TRL DPO/ORPO preference
 *    pair (`prompt`, `chosen` [final version], `rejected` [recommended version]), NEVER as `"adopted"`.
 * 4. Audience & privacy (DEC-BP-044): organization-wide audience ONLY for training exports; restricted
 *    decisions are excluded from training exports and marked retrieval/evaluation-only; structure-only
 *    by default (content only where department content capture is enabled); ZERO outcome-reward training
 *    in Phase 1; `unknown` outcomes strictly excluded; user opt-outs, erasures & legal holds respected.
 */

export const DECISION_TRACE_CAPABILITIES = {
  preview: "models.learning.datasets.decisionTraces.preview",
  export: "models.learning.datasets.decisionTraces.export",
} as const;

const CROISSANT_SPEC = "http://mlcommons.org/croissant/1.0";
const CROISSANT_RAI_SPEC = "http://mlcommons.org/croissant/RAI/1.0";
const JSONL_MIME = "application/jsonlines";

export interface DecisionTraceExportInput {
  purpose?: "training" | "retrieval_eval";
  includeContent?: boolean;
  decisionTypeIds?: string[];
  departmentIds?: string[];
  since?: string | number;
  until?: string | number;
  limit?: number;
}

export interface ExportedEvidenceRef {
  id: string;
  kind: string;
  assertion: EvidenceAssertion;
  eligibleAsTarget: boolean;
  lineage: {
    rootOriginId: string;
    wasDerivedFrom: string[];
    sameSourceGroupId: string;
    isRestatement: boolean;
  };
  optionId?: string;
  optionVersion?: number;
  stance?: string;
  scope?: string;
  outcomeStepKey?: string;
  gradedOutcome?: string;
}

export interface DecisionTraceSftSample {
  messages: TrlMessage[];
  metadata: {
    sampleType: "sft";
    decisionId: string;
    decisionTypeSlug?: string;
    adoptionLabel: "adopted" | "human_decided";
    captureMode: "structure_only" | "content";
    audience: "org_wide" | "restricted";
    trainingEligible: boolean;
    chosenOptionId: string;
    chosenOptionVersion?: number;
    evidence: ExportedEvidenceRef[];
    trainingTargets: ExportedEvidenceRef[];
    confirmedOutcomeSteps: Array<{ stepKey: string; gradedOutcome: string }>;
  };
}

export interface DecisionTracePreferenceSample {
  prompt: TrlMessage[];
  chosen: TrlMessage[];
  rejected: TrlMessage[];
  metadata: {
    sampleType: "preference_pair";
    decisionId: string;
    decisionTypeSlug?: string;
    adoptionLabel: "modified_then_adopted";
    captureMode: "structure_only" | "content";
    audience: "org_wide" | "restricted";
    trainingEligible: boolean;
    optionId: string;
    recommendedVersion: number;
    finalVersion: number;
    evidence: ExportedEvidenceRef[];
    trainingTargets: ExportedEvidenceRef[];
    confirmedOutcomeSteps: Array<{ stepKey: string; gradedOutcome: string }>;
  };
}

export interface DecisionTraceDatasetResult {
  workspace: string;
  purpose: "training" | "retrieval_eval";
  trainingEligible: boolean;
  outcomeRewardTraining: false;
  generatedAt: string;
  counts: {
    inspectedTraces: number;
    exportedSftSamples: number;
    exportedPreferencePairs: number;
    totalExportedSamples: number;
    structureOnlySamples: number;
    contentSamples: number;
  };
  exclusions: {
    restrictedAudienceRetrievalOrEvalOnly: number;
    underLegalHold: number;
    optedOutOrErased: number;
    inferredOnlyEvidenceExcludedAsTarget: number;
    unknownOutcomesExcluded: number;
    undecidedSkipped: number;
  };
  retrievalOrEvalOnlyDecisionIds: string[];
  sftSamples: DecisionTraceSftSample[];
  preferencePairs: DecisionTracePreferenceSample[];
  trlJsonl?: {
    sftJsonl: string;
    preferencesJsonl: string;
    files: Array<{
      path: string;
      contentType: string;
      sha256: string;
      contentSizeBytes: number;
      content: string;
    }>;
  };
  croissant?: Record<string, unknown>;
}

const sha256Hex = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

function parseOptionalMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed));
  }
  throw new WorkspaceError("invalid_input", `Invalid timestamp filter: ${String(raw)}`);
}

/**
 * Determines whether one evidence item may serve as a training target (`DEC-BP-113`, `DEC-AT-110`):
 * ONLY `stated`, `confirmed`, or outcome-confirmed (`outcome_step` with `completed_in_business_terms`
 * and non-inferred/non-rejected assertion). `inferred`-only and `rejected` evidence NEVER qualify!
 */
export function isEvidenceEligibleTrainingTarget(entry: DecisionTraceExportEvidenceEntry): boolean {
  const { item } = entry;
  if (item.assertion === "inferred" || item.assertion === "rejected") return false;
  if (item.kind === "outcome_step") {
    return item.gradedOutcome === "completed_in_business_terms" && (item.assertion === "stated" || item.assertion === "confirmed");
  }
  return item.assertion === "stated" || item.assertion === "confirmed";
}

function isDepartmentContentCaptureEnabled(
  policies: readonly LearningCapturePolicy[],
  departmentId: string | undefined,
): boolean {
  if (!departmentId) {
    // Organization-wide content capture applies only if explicitly enabled for decisions or '*'.
    return policies.some(
      (p) => p.scopeType === "organization" && (p.app === "decisions" || p.app === "*") && p.contentCapture,
    );
  }
  const deptSpecific = policies.find(
    (p) => p.scopeType === "department" && p.scopeId === departmentId && p.app === "decisions",
  );
  if (deptSpecific) return deptSpecific.contentCapture;
  const deptWildcard = policies.find(
    (p) => p.scopeType === "department" && p.scopeId === departmentId && p.app === "*",
  );
  if (deptWildcard) return deptWildcard.contentCapture;
  return false;
}

function cleanText(raw: string): string {
  return deidentifyText(raw, {
    rules: { replacePerson: true, replaceMoney: true, replaceIdentifier: true },
  }).value;
}

function formatOptionVersionText(
  trace: DecisionTraceExportRecord,
  optionId: string,
  version: number | undefined,
  captureMode: "structure_only" | "content",
  fallbackSummary?: string,
): string {
  const opt = trace.decision.options.find((o) => o.id === optionId);
  const ver = version !== undefined
    ? opt?.versions.find((v) => v.version === version)
    : opt?.versions.at(-1);
  if (captureMode === "structure_only") {
    return JSON.stringify({
      typeSlug: trace.typeSlug ?? "decision",
      optionId,
      optionVersion: version ?? ver?.version ?? 1,
      hasConditions: Boolean(trace.decision.choice?.conditions?.length),
      scope: trace.decision.scope,
      reversibility: trace.decision.reversibility,
    });
  }
  const title = opt?.title ? cleanText(opt.title) : optionId;
  const summary = ver?.summary
    ? cleanText(ver.summary)
    : fallbackSummary
      ? cleanText(fallbackSummary)
      : `Option ${optionId} v${version ?? 1}`;
  return `${title} (v${version ?? ver?.version ?? 1}): ${summary}`;
}

function buildPromptText(
  trace: DecisionTraceExportRecord,
  captureMode: "structure_only" | "content",
  evidenceRefs: readonly ExportedEvidenceRef[],
): string {
  const typeLabel = trace.typeSlug ?? trace.decision.typeId ?? "working_decision";
  if (captureMode === "structure_only") {
    return JSON.stringify({
      task: "decision_recommendation",
      decisionType: typeLabel,
      scope: trace.decision.scope,
      reversibility: trace.decision.reversibility,
      optionCount: trace.decision.options.length,
      targetEvidenceKinds: evidenceRefs.filter((e) => e.eligibleAsTarget).map((e) => e.kind),
    });
  }
  const question = cleanText(trace.decision.question);
  const optionsDesc = trace.decision.options
    .map((o) => `- ${cleanText(o.title)} (v${o.currentVersion}): ${cleanText(o.versions.at(-1)?.summary ?? "")}`)
    .join("\n");
  return `Decision type: ${typeLabel}\nQuestion: ${question}\nOptions:\n${optionsDesc}`;
}

function buildCroissantMetadata(
  workspace: string,
  purpose: "training" | "retrieval_eval",
  generatedAtIso: string,
  files: Array<{ path: string; sha256: string; contentSizeBytes: number; shape: "sft" | "preferences"; count: number }>,
  counts: DecisionTraceDatasetResult["counts"],
  exclusions: DecisionTraceDatasetResult["exclusions"],
): Record<string, unknown> {
  const distribution = files.map((f) => ({
    "@type": "cr:FileObject",
    "@id": f.path.replace(/[^a-z0-9]+/gi, "-"),
    name: f.path,
    description: f.shape === "preferences"
      ? "TRL DPO/ORPO preference pairs from modified_then_adopted agent recommendations (never labelled adopted)"
      : "TRL SFT decision-trace samples from stated/confirmed decision evidence and adopted recommendations",
    contentUrl: f.path,
    encodingFormat: JSONL_MIME,
    sha256: f.sha256,
    contentSize: `${f.contentSizeBytes} B`,
  }));

  const commonMetadataFields = (fileId: string) => [
    {
      "@type": "cr:Field",
      "@id": `${fileId}/assertion`,
      name: "assertion",
      description: "Evidence assertion level (stated, confirmed, inferred, rejected); only stated, confirmed, and outcome-confirmed items serve as training targets.",
      dataType: "sc:Text",
      source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.metadata.evidence[*].assertion" } },
    },
    {
      "@type": "cr:Field",
      "@id": `${fileId}/lineage`,
      name: "lineage",
      description: "PROV-O lineage grouping (rootOriginId, wasDerivedFrom, sameSourceGroupId) preventing echo-chamber double-counting.",
      dataType: "sc:Text",
      source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.metadata.evidence[*].lineage" } },
    },
    {
      "@type": "cr:Field",
      "@id": `${fileId}/adoptionLabel`,
      name: "adoptionLabel",
      description: "Option-version recommendation adoption label (adopted vs modified_then_adopted).",
      dataType: "sc:Text",
      source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.metadata.adoptionLabel" } },
    },
    {
      "@type": "cr:Field",
      "@id": `${fileId}/trainingTargets`,
      name: "trainingTargets",
      description: "Stated, confirmed, and outcome-confirmed evidence targets (strictly excluding inferred-only evidence).",
      dataType: "sc:Text",
      source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.metadata.trainingTargets" } },
    },
  ];

  const recordSet = files.map((f) => {
    const fileId = f.path.replace(/[^a-z0-9]+/gi, "-");
    if (f.shape === "preferences") {
      return {
        "@type": "cr:RecordSet",
        "@id": `${fileId}-records`,
        name: "decision_trace_preference_pairs",
        description: `TRL DPO/ORPO preference pairs (${f.count} samples) for modified_then_adopted option versions`,
        field: [
          { "@type": "cr:Field", "@id": `${fileId}/prompt`, name: "prompt", description: "Decision prompt messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.prompt" } } },
          { "@type": "cr:Field", "@id": `${fileId}/chosen`, name: "chosen", description: "Final decided option version completion", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.chosen" } } },
          { "@type": "cr:Field", "@id": `${fileId}/rejected`, name: "rejected", description: "Earlier agent-recommended option version before modification", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.rejected" } } },
          { "@type": "cr:Field", "@id": `${fileId}/optionVersions`, name: "optionVersions", description: "Recommended vs final option version numbers", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.metadata" } } },
          ...commonMetadataFields(fileId),
        ],
      };
    }
    return {
      "@type": "cr:RecordSet",
      "@id": `${fileId}-records`,
      name: "decision_trace_sft_records",
      description: `TRL conversational SFT decision-trace records (${f.count} samples)`,
      field: [
        { "@type": "cr:Field", "@id": `${fileId}/messages`, name: "messages", description: "TRL conversational messages for decision recommendation and choice", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.messages" } } },
        ...commonMetadataFields(fileId),
      ],
    };
  });

  return {
    "@context": {
      "@language": "en",
      "@vocab": "https://schema.org/",
      conformsTo: "dct:conformsTo",
      cr: "http://mlcommons.org/croissant/",
      rai: "http://mlcommons.org/croissant/RAI/",
      dataType: { "@id": "cr:dataType", "@type": "@vocab" },
      dct: "http://purl.org/dc/terms/",
      extract: "cr:extract",
      field: "cr:field",
      fileObject: "cr:fileObject",
      jsonPath: "cr:jsonPath",
      recordSet: "cr:recordSet",
      sc: "https://schema.org/",
      source: "cr:source",
    },
    "@type": "sc:Dataset",
    conformsTo: [CROISSANT_SPEC, CROISSANT_RAI_SPEC],
    name: `open-workspace-decision-traces-${workspace}`,
    description: "Organization decision-trace learning dataset exported in TRL JSONL with PROV-O evidence assertions, lineage, and E.2 option-version preference pairs.",
    version: "1.0.0",
    datePublished: generatedAtIso,
    license: "https://spdx.org/licenses/LicenseRef-Organization-Internal",
    isLiveDataset: false,
    creator: {
      "@type": "sc:Organization",
      name: `Open Workspace (${workspace})`,
    },
    keywords: ["open-workspace", "decision-traces", "trl", "dpo", "croissant-rai", "prov-o"],
    distribution,
    recordSet,
    "rai:dataCollection": "Decision traces collected from workspace decisions under structure-only default capture; content included only where department content capture is explicitly enabled.",
    "rai:dataPreprocessingProtocol": `Filtered to ${purpose === "training" ? "organization-wide audience only (restricted decisions excluded for retrieval/eval only)" : "retrieval/evaluation scope"}; excluded ${exclusions.underLegalHold} legal-hold trace(s), ${exclusions.optedOutOrErased} opted-out/erased trace(s), ${exclusions.inferredOnlyEvidenceExcludedAsTarget} inferred-only evidence target(s), and ${exclusions.unknownOutcomesExcluded} unknown outcome(s).`,
    "rai:dataLimitations": "Phase 1 strictly prohibits outcome-reward training (outcomeRewardTraining = false). Inferred-only evidence never serves as a training target. Unknown outcomes are excluded.",
    openWorkspaceProvenance: {
      workspace,
      datasetKind: "decision_traces",
      purpose,
      trainingEligible: purpose === "training",
      outcomeRewardTraining: false,
      counts,
      exclusions,
    },
  };
}

export interface DecisionTraceDatasetServiceOptions {
  learningRepository: LearningRepository;
  modelsRepository: ModelsRepository;
  decisionTraceExport?: () => DecisionTraceExportPort | undefined;
  requireLearningAdmin: (context: ExecutionContext) => Promise<void>;
  now?: () => number;
}

export function createDecisionTraceDatasetCapabilities(
  options: DecisionTraceDatasetServiceOptions,
): Capability[] {
  const { learningRepository, modelsRepository, requireLearningAdmin } = options;
  const now = options.now ?? Date.now;

  async function buildDataset(
    context: ExecutionContext,
    input: DecisionTraceExportInput,
    includeFiles: boolean,
  ): Promise<DecisionTraceDatasetResult> {
    await requireLearningAdmin(context);
    if (!(await hasConfiguredModel(modelsRepository, context.workspace))) {
      throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
    }

    const purpose = input.purpose ?? "training";
    const requestContent = Boolean(input.includeContent);
    const sinceMs = parseOptionalMs(input.since);
    const untilMs = parseOptionalMs(input.until);
    const tracePort = options.decisionTraceExport?.();
    if (!tracePort) {
      throw new WorkspaceError("unavailable", "Decision trace export port is not available.");
    }

    const [traces, policies, optOuts, erasedIds] = await Promise.all([
      tracePort.listTracesForDataset(context, {
        ...(input.decisionTypeIds?.length ? { decisionTypeIds: input.decisionTypeIds } : {}),
        ...(input.departmentIds?.length ? { departmentIds: input.departmentIds } : {}),
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(untilMs !== undefined ? { untilMs } : {}),
        limit: Math.min(1000, input.limit ?? 500),
      }),
      learningRepository.listPolicies(context.workspace),
      learningRepository.listOptOuts(context.workspace),
      learningRepository.erasedUserIds(context.workspace),
    ]);

    const optOutByUser = new Map(optOuts.map((o) => [o.userId, o]));
    const erasedSet = new Set(erasedIds);

    const exclusions = {
      restrictedAudienceRetrievalOrEvalOnly: 0,
      underLegalHold: 0,
      optedOutOrErased: 0,
      inferredOnlyEvidenceExcludedAsTarget: 0,
      unknownOutcomesExcluded: 0,
      undecidedSkipped: 0,
    };

    const retrievalOrEvalOnlyDecisionIds: string[] = [];
    const sftSamples: DecisionTraceSftSample[] = [];
    const preferencePairs: DecisionTracePreferenceSample[] = [];
    let structureOnlySamples = 0;
    let contentSamples = 0;

    for (const trace of traces) {
      const { decision } = trace;

      // 1. Respect legal holds.
      if (trace.underLegalHold) {
        exclusions.underLegalHold += 1;
        continue;
      }

      // 2. Respect user erasures and structure opt-outs.
      const hasErasedOrStructOptOut = trace.contributorUserIds.some(
        (uid) => erasedSet.has(uid) || optOutByUser.get(uid)?.structureOptOut === true,
      );
      if (hasErasedOrStructOptOut) {
        exclusions.optedOutOrErased += 1;
        continue;
      }

      // 3. Audience gating: organization-wide ONLY for model training (DEC-BP-044).
      if (trace.audience === "restricted") {
        retrievalOrEvalOnlyDecisionIds.push(decision.id);
        if (purpose === "training") {
          exclusions.restrictedAudienceRetrievalOrEvalOnly += 1;
          continue;
        }
      }

      // 4. Exclude undecided decisions from training/eval target exports.
      if (!decision.choice || !decision.choice.optionId || decision.choice.optionId === "none") {
        exclusions.undecidedSkipped += 1;
        continue;
      }

      // 5. Strip unknown outcomes strictly (DEC-BP-044, DEC-BP-106).
      const confirmedOutcomeSteps: Array<{ stepKey: string; gradedOutcome: string }> = [];
      for (const step of decision.outcomeSteps) {
        if (step.gradedOutcome === "unknown" || step.status === "unknown") {
          exclusions.unknownOutcomesExcluded += 1;
          continue;
        }
        if (step.gradedOutcome === "completed_in_business_terms") {
          confirmedOutcomeSteps.push({ stepKey: step.stepKey, gradedOutcome: step.gradedOutcome });
        }
      }
      for (const action of decision.actions) {
        if (action.gradedOutcome === "unknown") {
          exclusions.unknownOutcomesExcluded += 1;
        }
      }

      // 6. Map evidence with assertion & PROV-O lineage; strictly exclude unknown outcome evidence & inferred-only targets.
      const exportedEvidence: ExportedEvidenceRef[] = [];
      let hadInferredEvidence = false;
      for (const entry of trace.evidence) {
        if (entry.item.kind === "outcome_step" && entry.item.gradedOutcome === "unknown") {
          exclusions.unknownOutcomesExcluded += 1;
          continue;
        }
        if (entry.item.assertion === "inferred") hadInferredEvidence = true;
        const eligibleAsTarget = isEvidenceEligibleTrainingTarget(entry);
        exportedEvidence.push({
          id: entry.item.id,
          kind: entry.item.kind,
          assertion: entry.item.assertion,
          eligibleAsTarget,
          lineage: {
            rootOriginId: entry.rootOriginId,
            wasDerivedFrom: [...entry.item.provenance.wasDerivedFrom],
            sameSourceGroupId: entry.sameSourceGroupId,
            isRestatement: entry.isRestatement,
          },
          ...(entry.item.optionId ? { optionId: entry.item.optionId } : {}),
          ...(entry.item.optionVersion !== undefined ? { optionVersion: entry.item.optionVersion } : {}),
          ...(entry.item.stance ? { stance: entry.item.stance } : {}),
          ...(entry.item.scope ? { scope: entry.item.scope } : {}),
          ...(entry.item.outcomeStepKey ? { outcomeStepKey: entry.item.outcomeStepKey } : {}),
          ...(entry.item.gradedOutcome ? { gradedOutcome: entry.item.gradedOutcome } : {}),
        });
      }

      const trainingTargets = exportedEvidence.filter((e) => e.eligibleAsTarget);

      // CRITICAL RULE (DEC-BP-113 / DEC-AT-110):
      // If a decision has ONLY inferred/rejected evidence (zero stated/confirmed/outcome-confirmed targets),
      // it MUST NOT serve as a training target!
      if (exportedEvidence.length > 0 && trainingTargets.length === 0) {
        exclusions.inferredOnlyEvidenceExcludedAsTarget += 1;
        continue;
      }
      if (hadInferredEvidence) {
        // Count individual inferred evidence items excluded from trainingTargets as well.
        exclusions.inferredOnlyEvidenceExcludedAsTarget += exportedEvidence.filter((e) => e.assertion === "inferred").length;
      }

      // 7. Structure-only by default; content ONLY where department content capture is enabled & no contributor opted out of content.
      const contentOptOut = trace.contributorUserIds.some((uid) => optOutByUser.get(uid)?.contentOptOut === true);
      const allowContent =
        requestContent
        && !contentOptOut
        && isDepartmentContentCaptureEnabled(policies, decision.departmentId);
      const captureMode: "structure_only" | "content" = allowContent ? "content" : "structure_only";

      const promptText = buildPromptText(trace, captureMode, exportedEvidence);
      const chosenOptionId = decision.choice.optionId;
      const chosenOptionVersion = decision.choice.optionVersion;

      // 8. Check recommendation labels (E.2 / DEC-AT-101):
      //    - Same option & same version -> `"adopted"` (SFT)
      //    - Same option & later version -> `"modified_then_adopted"` exported as DPO/ORPO preference pair (NEVER `"adopted"`!)
      const effectiveLabels: Array<{
        optionId: string;
        recommendedVersion: number;
        chosenOptionId: string;
        chosenVersion?: number;
        adoptionLabel: RecommendationAdoptionLabel;
        recommendedSummary?: string;
        finalSummary?: string;
      }> = [];

      if (trace.recommendationLabels.length > 0) {
        for (const l of trace.recommendationLabels) {
          effectiveLabels.push({
            optionId: l.optionId,
            recommendedVersion: l.recommendedVersion,
            chosenOptionId: l.chosenOptionId,
            chosenVersion: l.chosenVersion,
            adoptionLabel: l.adoptionLabel,
            recommendedSummary: l.preferencePair?.recommendedSummary,
            finalSummary: l.preferencePair?.finalSummary,
          });
        }
      } else {
        for (const rec of decision.recommendations) {
          const adoptionLabel = classifyRecommendationAdoption(
            rec.optionId,
            rec.optionVersion,
            chosenOptionId,
            chosenOptionVersion,
          );
          effectiveLabels.push({
            optionId: rec.optionId,
            recommendedVersion: rec.optionVersion,
            chosenOptionId,
            chosenVersion: chosenOptionVersion,
            adoptionLabel,
          });
        }
      }

      let emittedForTrace = false;
      for (const label of effectiveLabels) {
        if (label.adoptionLabel === "modified_then_adopted") {
          const finalVersion = label.chosenVersion ?? chosenOptionVersion ?? label.recommendedVersion + 1;
          const chosenText = formatOptionVersionText(trace, label.optionId, finalVersion, captureMode, label.finalSummary);
          const rejectedText = formatOptionVersionText(trace, label.optionId, label.recommendedVersion, captureMode, label.recommendedSummary);
          preferencePairs.push({
            prompt: [{ role: "user", content: promptText }],
            chosen: [{ role: "assistant", content: chosenText }],
            rejected: [{ role: "assistant", content: rejectedText }],
            metadata: {
              sampleType: "preference_pair",
              decisionId: decision.id,
              ...(trace.typeSlug ? { decisionTypeSlug: trace.typeSlug } : {}),
              adoptionLabel: "modified_then_adopted",
              captureMode,
              audience: trace.audience,
              trainingEligible: purpose === "training" && trace.audience === "org_wide",
              optionId: label.optionId,
              recommendedVersion: label.recommendedVersion,
              finalVersion,
              evidence: exportedEvidence,
              trainingTargets,
              confirmedOutcomeSteps,
            },
          });
          emittedForTrace = true;
          if (captureMode === "content") contentSamples += 1;
          else structureOnlySamples += 1;
        } else if (label.adoptionLabel === "adopted") {
          const chosenText = formatOptionVersionText(trace, label.optionId, label.chosenVersion ?? label.recommendedVersion, captureMode);
          sftSamples.push({
            messages: [
              { role: "user", content: promptText },
              { role: "assistant", content: chosenText },
            ],
            metadata: {
              sampleType: "sft",
              decisionId: decision.id,
              ...(trace.typeSlug ? { decisionTypeSlug: trace.typeSlug } : {}),
              adoptionLabel: "adopted",
              captureMode,
              audience: trace.audience,
              trainingEligible: purpose === "training" && trace.audience === "org_wide",
              chosenOptionId,
              ...(chosenOptionVersion !== undefined ? { chosenOptionVersion } : {}),
              evidence: exportedEvidence,
              trainingTargets,
              confirmedOutcomeSteps,
            },
          });
          emittedForTrace = true;
          if (captureMode === "content") contentSamples += 1;
          else structureOnlySamples += 1;
        }
      }

      // If no recommendation matched adopted/modified_then_adopted, still export a human-decided SFT sample
      // when backed by stated/confirmed evidence (never inferred-only!).
      if (!emittedForTrace && trainingTargets.length > 0) {
        const chosenText = formatOptionVersionText(trace, chosenOptionId, chosenOptionVersion, captureMode);
        sftSamples.push({
          messages: [
            { role: "user", content: promptText },
            { role: "assistant", content: chosenText },
          ],
          metadata: {
            sampleType: "sft",
            decisionId: decision.id,
            ...(trace.typeSlug ? { decisionTypeSlug: trace.typeSlug } : {}),
            adoptionLabel: "human_decided",
            captureMode,
            audience: trace.audience,
            trainingEligible: purpose === "training" && trace.audience === "org_wide",
            chosenOptionId,
            ...(chosenOptionVersion !== undefined ? { chosenOptionVersion } : {}),
            evidence: exportedEvidence,
            trainingTargets,
            confirmedOutcomeSteps,
          },
        });
        if (captureMode === "content") contentSamples += 1;
        else structureOnlySamples += 1;
      }
    }

    const generatedAtIso = new Date(now()).toISOString();
    const counts = {
      inspectedTraces: traces.length,
      exportedSftSamples: sftSamples.length,
      exportedPreferencePairs: preferencePairs.length,
      totalExportedSamples: sftSamples.length + preferencePairs.length,
      structureOnlySamples,
      contentSamples,
    };

    const result: DecisionTraceDatasetResult = {
      workspace: context.workspace,
      purpose,
      trainingEligible: purpose === "training",
      outcomeRewardTraining: false,
      generatedAt: generatedAtIso,
      counts,
      exclusions,
      retrievalOrEvalOnlyDecisionIds,
      sftSamples,
      preferencePairs,
    };

    if (includeFiles) {
      const sftJsonl = sftSamples.length
        ? `${sftSamples.map((s) => JSON.stringify(s)).join("\n")}\n`
        : "";
      const preferencesJsonl = preferencePairs.length
        ? `${preferencePairs.map((p) => JSON.stringify(p)).join("\n")}\n`
        : "";
      const files: Array<{ path: string; contentType: string; sha256: string; contentSizeBytes: number; content: string }> = [];
      const croissantSpecs: Array<{ path: string; sha256: string; contentSizeBytes: number; shape: "sft" | "preferences"; count: number }> = [];

      if (sftSamples.length > 0 || preferencePairs.length === 0) {
        const sftSha = sha256Hex(sftJsonl);
        const sftSize = Buffer.byteLength(sftJsonl, "utf8");
        files.push({
          path: "train_sft.jsonl",
          contentType: JSONL_MIME,
          sha256: sftSha,
          contentSizeBytes: sftSize,
          content: sftJsonl,
        });
        croissantSpecs.push({ path: "train_sft.jsonl", sha256: sftSha, contentSizeBytes: sftSize, shape: "sft", count: sftSamples.length });
      }
      if (preferencePairs.length > 0) {
        const prefSha = sha256Hex(preferencesJsonl);
        const prefSize = Buffer.byteLength(preferencesJsonl, "utf8");
        files.push({
          path: "train_preferences.jsonl",
          contentType: JSONL_MIME,
          sha256: prefSha,
          contentSizeBytes: prefSize,
          content: preferencesJsonl,
        });
        croissantSpecs.push({
          path: "train_preferences.jsonl",
          sha256: prefSha,
          contentSizeBytes: prefSize,
          shape: "preferences",
          count: preferencePairs.length,
        });
      }

      const croissant = buildCroissantMetadata(context.workspace, purpose, generatedAtIso, croissantSpecs, counts, exclusions);
      const croissantText = `${JSON.stringify(croissant, null, 2)}\n`;
      files.push({
        path: "croissant.json",
        contentType: "application/ld+json",
        sha256: sha256Hex(croissantText),
        contentSizeBytes: Buffer.byteLength(croissantText, "utf8"),
        content: croissantText,
      });

      result.trlJsonl = {
        sftJsonl,
        preferencesJsonl,
        files,
      };
      result.croissant = croissant;
    }

    return result;
  }

  const inputSchema: JsonSchema & { type: "object" } = {
    type: "object",
    additionalProperties: false,
    properties: {
      purpose: { type: "string", enum: ["training", "retrieval_eval"], description: "Training exports include org-wide decisions only; retrieval_eval marks restricted decisions retrieval/eval-only." },
      includeContent: { type: "boolean", description: "Include de-identified content only where department content capture is explicitly enabled (defaults to structure-only)." },
      decisionTypeIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 200 } },
      departmentIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 200 } },
      since: { anyOf: [{ type: "string", minLength: 4, maxLength: 64 }, { type: "integer", minimum: 0 }] },
      until: { anyOf: [{ type: "string", minLength: 4, maxLength: 64 }, { type: "integer", minimum: 0 }] },
      limit: { type: "integer", minimum: 1, maximum: 1000 },
    },
  };

  const anyObject: JsonSchema = { type: "object", additionalProperties: true };
  const outputSchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [
      "workspace",
      "purpose",
      "trainingEligible",
      "outcomeRewardTraining",
      "generatedAt",
      "counts",
      "exclusions",
      "retrievalOrEvalOnlyDecisionIds",
      "sftSamples",
      "preferencePairs",
    ],
    properties: {
      workspace: { type: "string" },
      purpose: { type: "string", enum: ["training", "retrieval_eval"] },
      trainingEligible: { type: "boolean" },
      outcomeRewardTraining: { type: "boolean", const: false },
      generatedAt: { type: "string" },
      counts: anyObject,
      exclusions: anyObject,
      retrievalOrEvalOnlyDecisionIds: { type: "array", items: { type: "string" } },
      sftSamples: { type: "array", items: anyObject },
      preferencePairs: { type: "array", items: anyObject },
      trlJsonl: anyObject,
      croissant: anyObject,
    },
  };

  const wrap = (
    definition: CapabilityDefinition,
    includeFiles: boolean,
  ): Capability => ({
    definition,
    availability: async (context) => {
      if (!(await hasConfiguredModel(modelsRepository, context.workspace))) {
        return { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON };
      }
      return { state: "ready" };
    },
    run: (async (input: DecisionTraceExportInput, context: ExecutionContext) =>
      buildDataset(context, input ?? {}, includeFiles)) as Capability["run"],
  });

  const adminBase = {
    version: 1,
    module: "models",
    execution: "inline",
    openWorld: false,
    administrative: true,
    channels: ["http", "mcp", "cli", "automation"] as const,
  } as const;

  return [
    wrap(
      {
        ...adminBase,
        id: DECISION_TRACE_CAPABILITIES.preview,
        kind: "query",
        effect: "none",
        idempotent: true,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "models.learning" }],
        description: "Previews eligible BP54 decision-trace samples with PROV-O evidence assertions, lineage, and E.2 option-version preference pairs, enforcing org-wide training audience gating, structure-only default, opt-outs/erasures, legal holds, and exclusion of inferred-only targets and unknown outcomes. Unavailable when no AI model is configured.",
        input: inputSchema,
        output: outputSchema,
      },
      false,
    ),
    wrap(
      {
        ...adminBase,
        id: DECISION_TRACE_CAPABILITIES.export,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        requires: { scopes: ["write"] },
        acts: [{ act: "export", resource: "models.learning" }],
        description: "Exports BP54 decision-trace datasets as TRL JSONL (SFT + DPO/ORPO modified_then_adopted preference pairs) with Croissant 1.0 + Croissant-RAI JSON-LD metadata carrying assertion and lineage. Excludes inferred-only evidence as targets, restricted decisions from training exports, unknown outcomes, legal holds, and opted-out/erased users, with zero outcome-reward training in Phase 1.",
        input: inputSchema,
        output: outputSchema,
      },
      true,
    ),
  ];
}
