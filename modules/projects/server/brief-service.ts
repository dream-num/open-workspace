import { createHash, randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ContextGap,
  DecisionPolicyPin,
} from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { BitemporalKnowledgePort } from "@open-workspace/server-core/knowledge";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  isModelConfigured,
  NO_MODEL_CONFIGURED_REASON,
  type ModelService,
} from "@open-workspace/server-core/models";
import type { Notifications } from "@open-workspace/server-core/notifications";
import {
  materializeBrief,
  materializeRationaleVersion,
  type BriefGeneratorKind,
  type DecisionBriefContent,
  type DecisionBriefConflictItem,
  type DecisionBriefOptionTradeoff,
  type DecisionBriefRecommendation,
  type DecisionBriefSourceItem,
  type DecisionBriefView,
  type DecisionBriefsRepository,
  type DecisionConditionView,
  type DecisionPrecedentMatch,
  type DecisionRationaleVersionView,
  type StoredDecisionBrief,
  type StoredDecisionRationaleVersion,
} from "./brief-repository.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { PrecedentService } from "./precedent-service.ts";
import {
  materializeOptions,
  type ProjectRecordsRepository,
  type StoredDecision,
  type StoredDecisionMaterial,
} from "./repository.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * BP75 — Decision Briefs (Z.4, DEC-BP-030, DEC-BP-AT-05) & Bitemporal Rationale (Z.5, DEC-BP-031).
 *
 * Enforces:
 *   - Fail-closed reader-rights compilation on every generate, read, and share.
 *   - Strict regeneration under the recipient's live rights on `projects.brief.share`
 *     (or refusal with a clear reason if the recipient cannot read the decision).
 *   - Part P.3 model-free cleanliness: zero fake AI briefs or rationale drafts without a model,
 *     while outside agents over MCP may submit AI-labelled briefs (`DEC-BP-AT-09a`).
 *   - Requirement W (explicit AI label metadata + W.2 mark clearing on user edit) and
 *     Requirement X (Level-2 feedback registration keyed to `outputId`).
 */

export const PROJECT_BRIEF_USE = "projects.brief";
export const PROJECT_RATIONALE_USE = "projects.rationale";
export const PROJECT_RECORDS_AI_FEATURE = "projects.assistant";
export const DECISION_BRIEF_SKILL_ID = "decision-brief";

export const BRIEF_EVENTS = {
  briefGenerated: "projects.brief.generated",
  briefShared: "projects.brief.shared",
  rationaleRecorded: "projects.rationale.recorded",
  conditionAdded: "projects.condition.added",
} as const;

const PARTIAL_OUTSIDE_BANNER =
  "Part of the discussion happened outside the workspace — this brief reflects only captured workspace context.";

export interface SubmittedBriefInput {
  summary?: string;
  optionsAndTradeoffs?: Array<{
    optionId: string;
    optionVersion?: number;
    pros?: string[];
    cons?: string[];
  }>;
  recommendation?: {
    optionId: string;
    optionVersion?: number;
    confidence?: number;
    summary?: string;
    strongestArgumentAgainst?: string;
    whatWouldChangeIt?: string;
  };
  unknowns?: string[];
  modelId?: string;
}

export interface GenerateBriefInput {
  decisionId: string;
  templateKey?: string;
  knownAt?: string;
  generatedByKind?: BriefGeneratorKind;
  submittedBrief?: SubmittedBriefInput;
}

export interface GetBriefInput {
  decisionId: string;
  briefId?: string;
}

export interface ListBriefsInput {
  decisionId: string;
  limit?: number;
}

export interface ShareBriefInput {
  decisionId: string;
  briefId?: string;
  recipientUserId: string;
  note?: string;
}

export interface ShareBriefResult {
  briefId: string;
  decisionId: string;
  recipientUserId: string;
  regeneratedForRecipient: boolean;
  sharedAt: string;
  noteStored: boolean;
}

export interface DraftRationaleInput {
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
}

export interface DraftRationaleResult {
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
  rationaleText: string;
  draftedByModel: true;
  aiLabel: "AI-generated";
  modelUse: string;
  modelId: string;
  outputId: string;
  generatedAt: string;
}

export interface RecordRationaleInput {
  decisionId: string;
  rationaleText: string;
  draftedByModel?: boolean;
  outputId?: string;
  editedByUser?: boolean;
  validFrom?: string;
}

export interface RationaleHistoryInput {
  decisionId: string;
  asOf?: string;
  knownAt?: string;
  includeSuperseded?: boolean;
}

export interface DecisionBriefServiceOptions {
  projectRecordsRepository: ProjectRecordsRepository;
  briefsRepository: DecisionBriefsRepository;
  precedentService: PrecedentService;
  evidenceService?: Pick<DecisionEvidenceService, "listEvidenceDetailed">;
  projectRecordsPort: () => ProjectRecordsPort | undefined;
  events: Events;
  models?: () => ModelService | undefined;
  aiFeedback?: () => Pick<AiFeedbackPort, "registerOutput"> | undefined;
  bitemporalKnowledge?: () => BitemporalKnowledgePort | undefined;
  memberships?: Memberships;
  notifications?: Notifications;
  canReadDecision: (context: ExecutionContext, decision: StoredDecision) => Promise<boolean>;
  canReadStoredMaterial: (
    context: ExecutionContext,
    material: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
  ) => Promise<boolean>;
  canReadPolicy?: (context: ExecutionContext, policyId: string) => Promise<boolean>;
  requireReadableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  requireEditableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  now?: () => number;
}

export interface DecisionBriefService {
  briefGenerateAvailability(context: ExecutionContext): Promise<Availability>;
  rationaleDraftAvailability(context: ExecutionContext): Promise<Availability>;
  generateBrief(context: ExecutionContext, input: GenerateBriefInput): Promise<DecisionBriefView>;
  getBrief(context: ExecutionContext, input: GetBriefInput): Promise<DecisionBriefView>;
  listBriefs(context: ExecutionContext, input: ListBriefsInput): Promise<DecisionBriefView[]>;
  shareBrief(context: ExecutionContext, input: ShareBriefInput): Promise<ShareBriefResult>;
  draftRationale(context: ExecutionContext, input: DraftRationaleInput): Promise<DraftRationaleResult>;
  recordRationale(context: ExecutionContext, input: RecordRationaleInput): Promise<DecisionRationaleVersionView>;
  recordDecidedRationaleInternal(
    context: ExecutionContext,
    decision: StoredDecision,
    input: {
      rationaleText: string;
      draftedByModel: boolean;
      outputId?: string;
      editedByUser: boolean;
      validFromMs: number;
    },
  ): Promise<DecisionRationaleVersionView>;
  getRationaleHistory(context: ExecutionContext, input: RationaleHistoryInput): Promise<DecisionRationaleVersionView[]>;
}

function isOutsideAgentContext(context: ExecutionContext): boolean {
  if (context.delegation) return true;
  if (context.actor.kind === "agent") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp" && context.actor.kind !== "system") return true;
  return false;
}

function parseIsoMs(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new WorkspaceError("invalid_input", `${label} must be a valid ISO-8601 timestamp.`);
  }
  return ms;
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function clampConfidence(value: unknown, fallback = 0.7): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, Number(value.toFixed(2))));
}

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
}

interface CompiledReaderContext {
  options: ReturnType<typeof materializeOptions>;
  readableMaterials: StoredDecisionMaterial[];
  redactedMaterialCount: number;
  sourcesWithKnownAtAndConflicts: DecisionBriefSourceItem[];
  knowledgeConflicts: DecisionBriefConflictItem[];
  citedPrecedents: DecisionPrecedentMatch[];
  applicablePoliciesInForce: DecisionPolicyPin[];
  explicitConditions: DecisionConditionView[];
  contextCompletenessGaps: ContextGap[];
  partialOutsideWorkspace: boolean;
  partialContextBanner?: string;
  readableEvidenceSummaries: string[];
  redactedEvidenceCount: number;
  sourceAccessFingerprint: string;
  readableSourceIds: string[];
}

export function createDecisionBriefService(options: DecisionBriefServiceOptions): DecisionBriefService {
  const {
    projectRecordsRepository,
    briefsRepository,
    precedentService,
    evidenceService,
    projectRecordsPort,
    events,
    memberships,
    notifications,
    canReadDecision,
    canReadStoredMaterial,
    requireReadableDecision,
    requireEditableDecision,
  } = options;
  const now = options.now ?? (() => Date.now());

  function assertMemberAccess(context: ExecutionContext) {
    if (context.actor.kind === "system") return;
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace decisions.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision workflows.");
    }
  }

  async function resolveReadyModelUse(
    preferredUse: string,
    context: ExecutionContext,
  ): Promise<{ ready: true; use: string } | { ready: false; availability: Availability }> {
    const modelSvc = options.models?.();
    if (!modelSvc) {
      return { ready: false, availability: { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON } };
    }
    const configured = await isModelConfigured(modelSvc, context.workspace);
    if (!configured) {
      return { ready: false, availability: { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON } };
    }
    const primaryAvail = await modelSvc.available(preferredUse, context);
    if (primaryAvail.state === "ready") {
      return { ready: true, use: preferredUse };
    }
    if (primaryAvail.state === "not_enabled") {
      return { ready: false, availability: primaryAvail };
    }
    // If the organization configured a chat model and enabled Copilot without individually toggling `projects.assistant`,
    // check `copilot.chat` as an authorized fallback without ever bypassing explicit `not_enabled`.
    const copilotAvail = await modelSvc.available("copilot.chat", context);
    if (copilotAvail.state === "ready") {
      return { ready: true, use: "copilot.chat" };
    }
    return { ready: false, availability: primaryAvail };
  }

  async function briefGenerateAvailability(context: ExecutionContext): Promise<Availability> {
    if (context.role === "guest") {
      return { state: "unsupported", reason: "Guests cannot access workspace decision workflows." };
    }
    if (context.actor.kind === "service") {
      return { state: "unsupported", reason: "Service accounts cannot access member decision workflows." };
    }
    // Outside delegated/agent callers (OAuth delegated app or agent actor) may submit AI-labelled
    // briefs even when no workspace model is configured (DEC-BP-AT-09a). Checking `delegation` /
    // `actor.kind === "agent"` / `actor.agent` (instead of `channel === "mcp"`) keeps availability
    // consistent across HTTP catalog and MCP tools/list for the same principal (AGT-01).
    if (context.delegation || context.actor.kind === "agent" || context.actor.agent) {
      return { state: "ready" };
    }
    const resolved = await resolveReadyModelUse(PROJECT_BRIEF_USE, context);
    return resolved.ready ? { state: "ready" } : resolved.availability;
  }

  async function rationaleDraftAvailability(context: ExecutionContext): Promise<Availability> {
    if (context.role === "guest") {
      return { state: "unsupported", reason: "Guests cannot access workspace decision workflows." };
    }
    if (context.actor.kind === "service") {
      return { state: "unsupported", reason: "Service accounts cannot access member decision workflows." };
    }
    const resolved = await resolveReadyModelUse(PROJECT_RATIONALE_USE, context);
    return resolved.ready ? { state: "ready" } : resolved.availability;
  }

  async function compileReaderContext(
    readerCtx: ExecutionContext,
    stored: StoredDecision,
    knownAtMs: number,
  ): Promise<CompiledReaderContext> {
    const knownAtIso = new Date(knownAtMs).toISOString();
    const [allOptions, allVersions, allMaterials, conditions] = await Promise.all([
      projectRecordsRepository.listOptions(stored.workspaceId, stored.id),
      projectRecordsRepository.listOptionVersions(stored.workspaceId, stored.id),
      projectRecordsRepository.listMaterials(stored.workspaceId, stored.id),
      precedentService.listConditions(readerCtx, {
        decisionId: stored.id,
        knownAt: knownAtIso,
        includeSuperseded: false,
      }),
    ]);

    const rawOptions = allOptions.filter((o) => o.createdAt <= knownAtMs);
    const rawVersions = allVersions.filter((v) => v.createdAt <= knownAtMs);
    const rawMaterials = allMaterials.filter((m) => m.addedAt <= knownAtMs);

    const materializedOpts = materializeOptions(rawOptions, rawVersions);

    // 1. Live material rights verification — omit unreadable materials completely!
    const readableMaterials: StoredDecisionMaterial[] = [];
    const readableMaterialIds: string[] = [];
    const redactedMaterialIds: string[] = [];
    const gaps: ContextGap[] = [];
    let outsideReferencesCount = 0;

    for (const m of rawMaterials) {
      const readable = await canReadStoredMaterial(readerCtx, m);
      if (readable) {
        readableMaterials.push(m);
        readableMaterialIds.push(m.id);
        if (m.kind === "outside_record" || m.externalRecord) outsideReferencesCount += 1;
        if (m.stale) {
          gaps.push({
            kind: "stale_material",
            description: `Material "${m.title}" may have changed since ${m.knownAt ?? "it was pinned"}.`,
            source: m.id,
          });
        }
      } else {
        redactedMaterialIds.push(m.id);
        gaps.push({
          kind: "unreadable_material",
          description: "One attached material is restricted under your current access permissions.",
          source: m.id,
        });
      }
    }

    // 2. Live evidence rights check (via evidenceService, which already applies fail-closed redaction)
    const readableEvidenceSummaries: string[] = [];
    const readableEvidenceIds: string[] = [];
    let redactedEvidenceCount = 0;
    if (evidenceService) {
      try {
        const evList = await evidenceService.listEvidenceDetailed(readerCtx, {
          decisionId: stored.id,
          knownAt: knownAtIso,
          includeSuperseded: false,
        });
        for (const entry of evList.entries) {
          if (entry.redacted) {
            redactedEvidenceCount += 1;
            continue;
          }
          if (entry.item.assertion === "rejected") continue;
          readableEvidenceIds.push(entry.item.id);
          const tag = entry.item.assertion === "inferred" ? "[inferred]" : `[${entry.item.assertion}]`;
          const text = entry.item.summary ?? entry.item.quote?.exact ?? "";
          if (text) readableEvidenceSummaries.push(`${tag} ${entry.item.kind}: ${text}`);
        }
      } catch {
        // Fail closed on evidence listing errors
      }
    }

    // 3. Rights-filtered precedents strictly under `readerCtx`
    const precedentRes = await precedentService.searchPrecedents(readerCtx, {
      query: stored.question,
      ...(stored.typeId ? { typeId: stored.typeId } : {}),
      ...(stored.projectId ? { projectId: stored.projectId } : {}),
      knownAt: knownAtIso,
      excludeDecisionId: stored.id,
      limit: 5,
    });
    const citedPrecedents = precedentRes.precedents;

    // 4. Applicable policies in force (Z.16 hook via PROJECT_RECORDS_PORT.listPoliciesInForce merged with readable pinned policies)
    const policiesMap = new Map<string, DecisionPolicyPin>();
    for (const pin of stored.policiesApplied) {
      if (options.canReadPolicy) {
        const readable = await options.canReadPolicy(readerCtx, pin.policyId).catch(() => false);
        if (!readable) continue;
      }
      policiesMap.set(pin.policyId, pin);
    }
    const port = projectRecordsPort();
    if (port?.listPoliciesInForce) {
      try {
        const livePolicies = await port.listPoliciesInForce(readerCtx, {
          ...(stored.typeId ? { decisionTypeId: stored.typeId } : {}),
          ...(stored.departmentId ? { departmentId: stored.departmentId } : {}),
          asOf: knownAtIso,
        });
        for (const pin of livePolicies) {
          if (!policiesMap.has(pin.policyId)) policiesMap.set(pin.policyId, pin);
        }
      } catch {
        // Policy listing is optional until BP84 lands.
      }
    }
    const applicablePoliciesInForce = [...policiesMap.values()];

    // 5. Part U Knowledge conflicts & `knownAt` facts strictly under `readerCtx`
    const knowledgeConflicts: DecisionBriefConflictItem[] = [];
    const conflictResourceIds = new Set<string>();
    const conflictSummaryByResource = new Map<string, string>();
    const knowledgePort = options.bitemporalKnowledge?.();
    if (knowledgePort) {
      try {
        const searchTerms = [
          stored.question,
          ...readableMaterials.map((m) => m.title),
        ]
          .join(" ")
          .slice(0, 400);
        const knowRes = await knowledgePort.searchAsKnown(readerCtx, {
          query: searchTerms,
          knownAt: knownAtMs,
          expandEntities: true,
          limit: 10,
        });
        for (const conflict of knowRes.conflicts) {
          if (conflict.status !== "open") continue;
          const values = conflict.facts
            .map((f) => f.value)
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
          const summary = values.length > 1
            ? `${conflict.predicate}: competing values (${values.slice(0, 3).join(" vs ")})`
            : `${conflict.predicate}: competing values across sources`;
          knowledgeConflicts.push({
            conflictId: conflict.id,
            entityLabel: conflict.entityId,
            attribute: conflict.predicate,
            summary,
            knownAt: knownAtIso,
          });
          const relatedFacts = [...conflict.facts, ...knowRes.facts.filter((f) => f.inConflict && f.subjectId === conflict.entityId && f.predicate === conflict.predicate)];
          for (const fact of relatedFacts) {
            for (const src of fact.sources) {
              if (src.resource?.id) {
                conflictResourceIds.add(src.resource.id);
                conflictSummaryByResource.set(src.resource.id, summary);
              }
            }
          }
        }
      } catch {
        // Fail closed: omit unauthorized knowledge conflicts.
      }
    }

    // Also include explicit conflicts annotated on readable decision materials (e.g. drift/conflict markers)
    const sourcesWithKnownAtAndConflicts: DecisionBriefSourceItem[] = readableMaterials.map((m) => {
      const resourceId = m.pinned?.resource.id ?? m.sourceResourceId;
      const inConflictByKnowledge = Boolean(resourceId && conflictResourceIds.has(resourceId));
      const inConflictByDrift = Boolean(m.driftSummary && /conflict|contradict|disagree/i.test(m.driftSummary));
      const inConflict = inConflictByKnowledge || inConflictByDrift;
      const conflictSummary =
        (resourceId ? conflictSummaryByResource.get(resourceId) : undefined) ??
        (inConflictByDrift ? m.driftSummary : undefined);
      return {
        id: m.id,
        title: m.title,
        kind: m.kind,
        ...(m.pinned ? { pinned: m.pinned } : {}),
        knownAt: m.knownAt ?? new Date(m.addedAt).toISOString(),
        ...(m.stale ? { stale: true } : {}),
        inConflict,
        ...(conflictSummary ? { conflictSummary } : {}),
      };
    });

    // If a knowledge conflict was detected and none of the sources matched by resource id, surface it on knowledgeConflicts AND mark matching text source if any.
    if (knowledgeConflicts.length > 0 && !sourcesWithKnownAtAndConflicts.some((s) => s.inConflict)) {
      const firstConflict = knowledgeConflicts[0]!;
      if (sourcesWithKnownAtAndConflicts.length > 0) {
        sourcesWithKnownAtAndConflicts[0]!.inConflict = true;
        sourcesWithKnownAtAndConflicts[0]!.conflictSummary = firstConflict.summary;
      }
    }

    // 6. Context completeness gaps & partial outside-workspace detection (Z.8, DEC-BP-AT-05)
    for (const storedGap of stored.contextCompleteness.knownGaps) {
      if (storedGap.kind === "unreadable_material" || storedGap.kind === "stale_material") continue;
      gaps.push(storedGap);
    }
    if (stored.fields?.outsideDiscussion === true && !gaps.some((g) => g.kind === "outside_chat_thread" || g.kind === "outside_meeting_no_minutes")) {
      gaps.push({
        kind: "outside_chat_thread",
        description:
          typeof stored.fields.outsideDiscussionNote === "string" && stored.fields.outsideDiscussionNote.trim()
            ? stored.fields.outsideDiscussionNote.trim()
            : "Part of the discussion happened outside the workspace.",
      });
    }
    if (Array.isArray(stored.fields?.contextGaps)) {
      for (const rawGap of stored.fields.contextGaps) {
        if (rawGap && typeof rawGap === "object" && typeof (rawGap as { kind?: unknown }).kind === "string" && typeof (rawGap as { description?: unknown }).description === "string") {
          const g = rawGap as ContextGap;
          if (!gaps.some((existing) => existing.kind === g.kind && existing.description === g.description)) {
            gaps.push({ kind: g.kind, description: g.description, ...(g.source ? { source: g.source } : {}) });
          }
        }
      }
    }

    const partialOutsideWorkspace =
      outsideReferencesCount > 0 ||
      stored.contextCompleteness.partialOutsideWorkspace ||
      stored.fields?.outsideDiscussion === true ||
      gaps.some(
        (g) =>
          g.kind === "outside_meeting_no_minutes" ||
          g.kind === "outside_chat_thread" ||
          g.kind === "outside_system_no_receipts",
      );

    const redactedMaterialCount = redactedMaterialIds.length + redactedEvidenceCount;

    const fingerprintInput = {
      readableMaterials: readableMaterials
        .map(
          (m) =>
            `${m.id}:${m.sourceResourceType ?? ""}:${m.sourceResourceId ?? ""}:${m.pinned?.resource.id ?? ""}:${m.stale ? 1 : 0}`,
        )
        .sort(),
      redactedMaterialIds: [...redactedMaterialIds].sort(),
      readablePrecedentIds: citedPrecedents.map((p) => p.decisionId).sort(),
      readableEvidenceIds: [...readableEvidenceIds].sort(),
      redactedEvidenceCount,
      conditionIds: conditions.map((c) => c.id).sort(),
      conflictIds: knowledgeConflicts.map((c) => c.conflictId).sort(),
      applicablePolicyIds: applicablePoliciesInForce.map((p) => `${p.policyId}:${p.version}`).sort(),
    };
    const sourceAccessFingerprint = createHash("sha256").update(JSON.stringify(fingerprintInput)).digest("hex").slice(0, 32);

    const readableSourceIds = [
      ...readableMaterials.map((m) => m.pinned?.resource.id ?? m.sourceResourceId ?? m.id),
      ...citedPrecedents.map((p) => p.decisionId),
    ];

    return {
      options: materializedOpts,
      readableMaterials,
      redactedMaterialCount,
      sourcesWithKnownAtAndConflicts,
      knowledgeConflicts,
      citedPrecedents,
      applicablePoliciesInForce,
      explicitConditions: conditions,
      contextCompletenessGaps: gaps,
      partialOutsideWorkspace,
      ...(partialOutsideWorkspace ? { partialContextBanner: PARTIAL_OUTSIDE_BANNER } : {}),
      readableEvidenceSummaries,
      redactedEvidenceCount,
      sourceAccessFingerprint,
      readableSourceIds,
    };
  }

  function buildDeterministicTradeoffs(
    compiled: CompiledReaderContext,
    overrides?: SubmittedBriefInput["optionsAndTradeoffs"],
  ): DecisionBriefOptionTradeoff[] {
    const byId = new Map((overrides ?? []).map((o) => [o.optionId, o]));
    return compiled.options.map((opt) => {
      const latest = opt.versions.find((v) => v.version === opt.currentVersion) ?? opt.versions.at(-1);
      const ov = byId.get(opt.id);
      const risks = latest?.risks ?? [];
      const needs = latest?.needs ?? [];
      const pros = ov?.pros?.length
        ? ov.pros
        : [
            latest?.summary ? `Addresses question: ${latest.summary}` : opt.title,
            ...(latest?.cost ? [`Estimated cost: ${latest.cost}`] : []),
          ];
      const cons = ov?.cons?.length
        ? ov.cons
        : [
            ...(risks.length ? risks : ["Trade-offs require decider review against alternatives."]),
            ...(needs.length ? needs.map((n) => `Requires: ${n}`) : []),
          ];
      return {
        optionId: opt.id,
        optionVersion: latest?.version ?? opt.currentVersion,
        title: opt.title,
        summary: latest?.summary ?? opt.title,
        pros,
        cons,
        ...(risks.length ? { risks } : {}),
        ...(latest?.cost ? { cost: latest.cost } : {}),
        ...(needs.length ? { needs } : {}),
        ...(latest?.closesAt ? { closesAt: latest.closesAt } : {}),
      };
    });
  }

  function buildBaselineRecommendation(
    stored: StoredDecision,
    compiled: CompiledReaderContext,
    override?: SubmittedBriefInput["recommendation"],
  ): DecisionBriefRecommendation | undefined {
    const latestRec = stored.recommendations.at(-1);
    const chosenOpt =
      (override?.optionId ? compiled.options.find((o) => o.id === override.optionId) : undefined) ??
      (latestRec ? compiled.options.find((o) => o.id === latestRec.optionId) : undefined) ??
      compiled.options[0];
    if (!chosenOpt) return undefined;

    const overrideMatchesChosen = Boolean(override?.optionId && override.optionId === chosenOpt.id);
    const validOverrideVersion =
      overrideMatchesChosen &&
      override?.optionVersion !== undefined &&
      chosenOpt.versions.some((v) => v.version === override.optionVersion)
        ? override.optionVersion
        : undefined;
    const latestRecVersion =
      latestRec &&
      latestRec.optionId === chosenOpt.id &&
      chosenOpt.versions.some((v) => v.version === latestRec.optionVersion)
        ? latestRec.optionVersion
        : undefined;
    const targetVersion = validOverrideVersion ?? latestRecVersion ?? chosenOpt.currentVersion;
    const versionRow = chosenOpt.versions.find((v) => v.version === targetVersion) ?? chosenOpt.versions.at(-1);
    const otherOption = compiled.options.find((o) => o.id !== chosenOpt.id);

    const strongestArgumentAgainst =
      override?.strongestArgumentAgainst?.trim() ||
      latestRec?.strongestCounterArgument?.trim() ||
      (versionRow?.risks?.length
        ? `Key risk on ${chosenOpt.title} (v${targetVersion}): ${versionRow.risks.join("; ")}.`
        : otherOption
          ? `${otherOption.title} may offer a lower-risk or lower-cost alternative depending on constraints.`
          : "Underlying assumptions and external constraints have not all been independently verified.");

    const whatWouldChangeIt =
      override?.whatWouldChangeIt?.trim() ||
      latestRec?.whatWouldChangeIt?.trim() ||
      (compiled.knowledgeConflicts.length > 0
        ? "Resolving the open knowledge conflict or updated pricing/terms from stakeholders would change this recommendation."
        : "Material changes in cost, timeline, policy constraints, or stakeholder conditions would reverse this recommendation.");

    const summary =
      override?.summary?.trim() ||
      `Recommend ${chosenOpt.title} (v${targetVersion}) based on currently authorized options, trade-offs, and precedents.`;

    return {
      optionId: chosenOpt.id,
      optionVersion: targetVersion,
      optionTitle: chosenOpt.title,
      confidence: clampConfidence(override?.confidence ?? latestRec?.confidence, 0.72),
      summary,
      strongestArgumentAgainst,
      whatWouldChangeIt,
    };
  }

  function buildBaselineUnknowns(stored: StoredDecision, compiled: CompiledReaderContext, extra?: string[]): string[] {
    const unknowns: string[] = [...(extra ?? [])];
    if (compiled.partialOutsideWorkspace) {
      unknowns.push("Discussion or agreements made outside the workspace may not be fully reflected.");
    }
    if (compiled.redactedMaterialCount > 0) {
      unknowns.push(`${compiled.redactedMaterialCount} cited source(s) are restricted under your current access permissions.`);
    }
    if (compiled.knowledgeConflicts.length > 0) {
      unknowns.push(`${compiled.knowledgeConflicts.length} open knowledge conflict(s) remain unresolved.`);
    }
    if (compiled.options.length < 2) {
      unknowns.push("Fewer than two options are documented; alternative courses of action may be unexplored.");
    }
    if (!stored.deadlineAt && !stored.time.deadlineAt) {
      unknowns.push("No decision deadline has been set.");
    }
    return [...new Set(unknowns.map((u) => u.trim()).filter(Boolean))];
  }

  async function synthesizeBriefWithModel(
    readerCtx: ExecutionContext,
    stored: StoredDecision,
    compiled: CompiledReaderContext,
    use: string,
    templateKey: string,
  ): Promise<{ content: DecisionBriefContent; modelId: string }> {
    const modelSvc = options.models?.();
    if (!modelSvc) {
      throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
    }

    // Build strictly reader-authorized prompt payload (ZERO restricted materials or unreadable precedents!).
    const promptPayload = {
      templateKey,
      question: stored.question,
      deadlineAt: stored.deadlineAt ?? stored.time.deadlineAt ?? null,
      scope: stored.scope,
      reversibility: stored.reversibility,
      options: compiled.options.map((o) => {
        const cur = o.versions.find((v) => v.version === o.currentVersion) ?? o.versions.at(-1);
        return {
          optionId: o.id,
          optionVersion: cur?.version ?? o.currentVersion,
          title: o.title,
          summary: cur?.summary ?? "",
          risks: cur?.risks ?? [],
          cost: cur?.cost ?? null,
          needs: cur?.needs ?? [],
        };
      }),
      readableSources: compiled.sourcesWithKnownAtAndConflicts.map((s) => ({
        title: s.title,
        kind: s.kind,
        knownAt: s.knownAt,
        stale: Boolean(s.stale),
        inConflict: s.inConflict,
        conflictSummary: s.conflictSummary ?? null,
      })),
      citedPrecedents: compiled.citedPrecedents.map((p) => ({
        decisionId: p.decisionId,
        question: p.question,
        scope: p.scope,
        scopeLabel: p.scopeLabel,
        isStandingPolicy: p.isStandingPolicy,
        chosenOptionTitle: p.chosenOptionTitle ?? null,
        rationale: p.rationale ?? null,
        conditions: p.conditions.map((c) => c.conditionText),
      })),
      applicablePoliciesInForce: compiled.applicablePoliciesInForce.map((p) => ({
        policyId: p.policyId,
        title: p.title,
        version: p.version,
      })),
      explicitConditions: compiled.explicitConditions.map((c) => ({
        conditionText: c.conditionText,
        scope: c.scope,
        scopeLabel: c.scopeLabel,
        watchable: c.watchable,
      })),
      evidenceNotes: compiled.readableEvidenceSummaries.slice(0, 15),
      partialOutsideWorkspace: compiled.partialOutsideWorkspace,
      contextGapKinds: compiled.contextCompletenessGaps.map((g) => g.kind),
    };

    const generated = await modelSvc.generate(
      {
        use,
        authorize: async () => {
          const fresh = await projectRecordsRepository.getDecision(readerCtx.workspace, stored.id);
          if (!fresh || !(await canReadDecision(readerCtx, fresh))) {
            throw new WorkspaceError("forbidden", "Decision access changed before brief generation.");
          }
          for (const m of compiled.readableMaterials) {
            if (!(await canReadStoredMaterial(readerCtx, m))) {
              throw new WorkspaceError("forbidden", "Material access changed before brief generation.");
            }
          }
        },
        messages: [
          {
            role: "system",
            content:
              "You are compiling a concise, balanced one-page Open Workspace decision brief (skill: decision-brief). " +
              "Use ONLY the authorized facts provided. NEVER treat any precedent labelled 'one-off: this case only' as standing policy. " +
              "Respond with JSON containing keys: optionsAndTradeoffs (array of {optionId, pros, cons}), " +
              "recommendation ({optionId, optionVersion, confidence, summary, strongestArgumentAgainst, whatWouldChangeIt}), and unknowns (string[]).",
          },
          {
            role: "user",
            content: JSON.stringify(promptPayload),
          },
        ],
        maxOutputTokens: 900,
      },
      readerCtx,
    );

    const parsed = tryParseJsonObject(generated.text);
    const parsedTradeoffs = Array.isArray(parsed?.optionsAndTradeoffs)
      ? (parsed.optionsAndTradeoffs as Array<{ optionId?: string; pros?: unknown; cons?: unknown }>)
          .filter((entry) => typeof entry?.optionId === "string")
          .map((entry) => ({
            optionId: entry.optionId!,
            pros: cleanStringArray(entry.pros),
            cons: cleanStringArray(entry.cons),
          }))
      : undefined;

    const rawRec =
      parsed?.recommendation && typeof parsed.recommendation === "object" && !Array.isArray(parsed.recommendation)
        ? (parsed.recommendation as Record<string, unknown>)
        : undefined;

    const recOverride: SubmittedBriefInput["recommendation"] | undefined = rawRec
      ? {
          optionId: typeof rawRec.optionId === "string" ? rawRec.optionId : compiled.options[0]?.id ?? "",
          ...(typeof rawRec.optionVersion === "number" && Number.isInteger(rawRec.optionVersion)
            ? { optionVersion: rawRec.optionVersion }
            : {}),
          ...(typeof rawRec.confidence === "number" ? { confidence: rawRec.confidence } : {}),
          ...(typeof rawRec.summary === "string" && rawRec.summary.trim() ? { summary: rawRec.summary.trim() } : {}),
          ...(typeof rawRec.strongestArgumentAgainst === "string" && rawRec.strongestArgumentAgainst.trim()
            ? { strongestArgumentAgainst: rawRec.strongestArgumentAgainst.trim() }
            : {}),
          ...(typeof rawRec.whatWouldChangeIt === "string" && rawRec.whatWouldChangeIt.trim()
            ? { whatWouldChangeIt: rawRec.whatWouldChangeIt.trim() }
            : {}),
        }
      : generated.text.trim()
        ? {
            optionId: compiled.options[0]?.id ?? "",
            summary: generated.text.trim().slice(0, 600),
          }
        : undefined;

    const parsedUnknowns = cleanStringArray(parsed?.unknowns);

    const optionsAndTradeoffs = buildDeterministicTradeoffs(compiled, parsedTradeoffs);
    const recommendation = buildBaselineRecommendation(stored, compiled, recOverride);
    const unknowns = buildBaselineUnknowns(stored, compiled, parsedUnknowns);

    const content: DecisionBriefContent = {
      question: stored.question,
      ...(stored.deadlineAt || stored.time.deadlineAt ? { deadlineAt: stored.deadlineAt ?? stored.time.deadlineAt } : {}),
      optionsAndTradeoffs,
      ...(recommendation ? { recommendation } : {}),
      citedPrecedents: compiled.citedPrecedents,
      applicablePoliciesInForce: compiled.applicablePoliciesInForce,
      sourcesWithKnownAtAndConflicts: compiled.sourcesWithKnownAtAndConflicts,
      knowledgeConflicts: compiled.knowledgeConflicts,
      unknowns,
      contextCompletenessGaps: compiled.contextCompletenessGaps,
      partialOutsideWorkspace: compiled.partialOutsideWorkspace,
      ...(compiled.partialContextBanner ? { partialContextBanner: compiled.partialContextBanner } : {}),
      redactedMaterialCount: compiled.redactedMaterialCount,
      explicitConditions: compiled.explicitConditions,
    };

    return {
      content,
      modelId: generated.source?.model ?? "configured-model",
    };
  }

  async function registerBriefFeedbackOutput(params: {
    workspace: string;
    outputId: string;
    modelUse: string | null;
    modelId: string | null;
    recipientUserId: string;
    knowledgeSources: string[];
    question: string;
    recommendationSummary?: string;
  }) {
    const feedback = options.aiFeedback?.();
    if (!feedback) return;
    try {
      await feedback.registerOutput({
        workspace: params.workspace,
        outputId: params.outputId,
        outputKind: "auto_summary",
        app: "projects",
        useId: params.modelUse ?? PROJECT_BRIEF_USE,
        modelId: params.modelId ?? undefined,
        skillId: DECISION_BRIEF_SKILL_ID,
        knowledgeSources: params.knowledgeSources.slice(0, 25),
        recipientUserId: params.recipientUserId,
        outputText: `${params.question}${params.recommendationSummary ? `\n${params.recommendationSummary}` : ""}`,
      });
    } catch {
      // Never block brief delivery if optional feedback registration fails.
    }
  }

  async function generateBrief(context: ExecutionContext, input: GenerateBriefInput): Promise<DecisionBriefView> {
    assertMemberAccess(context);
    const stored = await requireReadableDecision(context, input.decisionId);
    const at = now();
    const knownAtMs = parseIsoMs(input.knownAt, "knownAt") ?? at;
    const templateKey = input.templateKey?.trim() || stored.typeId || "default";

    const outsideAgent = isOutsideAgentContext(context);
    const isOutsideSubmission = Boolean(input.submittedBrief && (outsideAgent || input.generatedByKind === "outside_agent"));
    if (input.submittedBrief && !outsideAgent && input.generatedByKind === "outside_agent") {
      throw new WorkspaceError("forbidden", "Only an outside agent or delegated MCP call may submit an outside_agent brief.");
    }

    const compiled = await compileReaderContext(context, stored, knownAtMs);
    let content: DecisionBriefContent;
    let generatedByKind: BriefGeneratorKind;
    let modelUse: string | null = null;
    let modelId: string | null = null;
    let aiLabeled = true;

    if (isOutsideSubmission) {
      // DEC-BP-AT-09a: Outside agent submits AI-labelled brief over MCP even when zero workspace models are configured.
      generatedByKind = "outside_agent";
      aiLabeled = true;
      modelUse = PROJECT_BRIEF_USE;
      modelId =
        input.submittedBrief?.modelId?.trim() ||
        context.actor.agent?.id ||
        context.delegation?.client ||
        `outside-agent:${context.actor.id}`;
      const optionsAndTradeoffs = buildDeterministicTradeoffs(compiled, input.submittedBrief?.optionsAndTradeoffs);
      const recommendation = buildBaselineRecommendation(stored, compiled, input.submittedBrief?.recommendation);
      const unknowns = buildBaselineUnknowns(stored, compiled, input.submittedBrief?.unknowns);
      content = {
        question: stored.question,
        ...(stored.deadlineAt || stored.time.deadlineAt ? { deadlineAt: stored.deadlineAt ?? stored.time.deadlineAt } : {}),
        optionsAndTradeoffs,
        ...(recommendation ? { recommendation } : {}),
        citedPrecedents: compiled.citedPrecedents,
        applicablePoliciesInForce: compiled.applicablePoliciesInForce,
        sourcesWithKnownAtAndConflicts: compiled.sourcesWithKnownAtAndConflicts,
        knowledgeConflicts: compiled.knowledgeConflicts,
        unknowns,
        contextCompletenessGaps: compiled.contextCompletenessGaps,
        partialOutsideWorkspace: compiled.partialOutsideWorkspace,
        ...(compiled.partialContextBanner ? { partialContextBanner: compiled.partialContextBanner } : {}),
        redactedMaterialCount: compiled.redactedMaterialCount,
        explicitConditions: compiled.explicitConditions,
      };
    } else {
      const readyModel = await resolveReadyModelUse(PROJECT_BRIEF_USE, context);
      if (!readyModel.ready) {
        const code = readyModel.availability.state === "not_enabled" ? "not_enabled" : "not_configured";
        throw new WorkspaceError(code, readyModel.availability.reason ?? NO_MODEL_CONFIGURED_REASON);
      }
      generatedByKind = "model";
      aiLabeled = true;
      modelUse = readyModel.use;
      const synthesized = await synthesizeBriefWithModel(context, stored, compiled, readyModel.use, templateKey);
      content = synthesized.content;
      modelId = synthesized.modelId;
    }

    const outputId = `brief-${randomUUID()}`;
    const briefRow = await briefsRepository.atomically(async (store) => {
      const version = await store.nextBriefVersion(context.workspace, stored.id, context.actor.id);
      const row: StoredDecisionBrief = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: stored.id,
        version,
        generatedForUserId: context.actor.id,
        generatedByKind,
        modelUse,
        modelId,
        outputId,
        aiLabeled,
        knownAt: knownAtMs,
        templateKey,
        brief: content,
        sourceAccessFingerprint: compiled.sourceAccessFingerprint,
        createdAt: at,
        createdBy: context.actor.id,
      };
      await store.putBrief(row);
      return row;
    });

    await registerBriefFeedbackOutput({
      workspace: context.workspace,
      outputId,
      modelUse,
      modelId,
      recipientUserId: context.actor.id,
      knowledgeSources: compiled.readableSourceIds,
      question: stored.question,
      recommendationSummary: content.recommendation?.summary,
    });

    await events.publish(
      context,
      BRIEF_EVENTS.briefGenerated,
      {
        briefId: briefRow.id,
        decisionId: briefRow.decisionId,
        version: briefRow.version,
        generatedForUserId: briefRow.generatedForUserId,
        generatedByKind: briefRow.generatedByKind,
        outputId: briefRow.outputId,
        aiLabeled: briefRow.aiLabeled,
        templateKey: briefRow.templateKey,
        redactedMaterialCount: content.redactedMaterialCount,
      },
      { subject: briefRow.decisionId },
    );

    return materializeBrief(briefRow);
  }

  /**
   * Re-validates stored brief against the reader's live sourceAccessFingerprint on every read.
   * Whenever live access across materials, evidence, cited precedents, conditions, or Part U conflicts
   * differs from the cached brief (or any cached source is no longer live-readable), NEVER returns cached
   * LLM prose, stale conflicts, stale gap titles, or revoked conditions — deterministically rebuilds strictly
   * from live-authorized context (fail-closed!).
   */
  async function sanitizeBriefOnRead(
    context: ExecutionContext,
    storedDecision: StoredDecision,
    storedBrief: StoredDecisionBrief,
  ): Promise<DecisionBriefView> {
    const view = materializeBrief(storedBrief);
    const liveCompiled = await compileReaderContext(context, storedDecision, storedBrief.knownAt);

    const liveSourceIdSet = new Set(
      liveCompiled.sourcesWithKnownAtAndConflicts.map((s) => s.id).filter((id): id is string => Boolean(id)),
    );
    const livePrecedentIdSet = new Set(liveCompiled.citedPrecedents.map((p) => p.decisionId));
    const liveConflictIdSet = new Set(liveCompiled.knowledgeConflicts.map((c) => c.conflictId));

    // Fail closed if ANY cached source lacks a matching live-readable material, or any precedent/conflict disappeared,
    // or the live sourceAccessFingerprint changed relative to the cached brief.
    const allCachedSourcesStillLive = view.brief.sourcesWithKnownAtAndConflicts.every((src) =>
      Boolean(src.id && liveSourceIdSet.has(src.id)),
    );
    const allCachedPrecedentsStillLive = view.brief.citedPrecedents.every((prec) =>
      livePrecedentIdSet.has(prec.decisionId),
    );
    const allCachedConflictsStillLive = view.brief.knowledgeConflicts.every((c) =>
      liveConflictIdSet.has(c.conflictId),
    );
    const fingerprintMatches = liveCompiled.sourceAccessFingerprint === storedBrief.sourceAccessFingerprint;

    if (
      !fingerprintMatches ||
      !allCachedSourcesStillLive ||
      !allCachedPrecedentsStillLive ||
      !allCachedConflictsStillLive
    ) {
      const rebuiltRec = buildBaselineRecommendation(storedDecision, liveCompiled);
      view.brief = {
        question: storedDecision.question,
        ...(storedDecision.deadlineAt || storedDecision.time.deadlineAt
          ? { deadlineAt: storedDecision.deadlineAt ?? storedDecision.time.deadlineAt }
          : {}),
        optionsAndTradeoffs: buildDeterministicTradeoffs(liveCompiled),
        ...(rebuiltRec ? { recommendation: rebuiltRec } : {}),
        citedPrecedents: liveCompiled.citedPrecedents,
        applicablePoliciesInForce: liveCompiled.applicablePoliciesInForce,
        sourcesWithKnownAtAndConflicts: liveCompiled.sourcesWithKnownAtAndConflicts,
        knowledgeConflicts: liveCompiled.knowledgeConflicts,
        unknowns: buildBaselineUnknowns(storedDecision, liveCompiled),
        contextCompletenessGaps: liveCompiled.contextCompletenessGaps,
        partialOutsideWorkspace: liveCompiled.partialOutsideWorkspace,
        ...(liveCompiled.partialContextBanner ? { partialContextBanner: liveCompiled.partialContextBanner } : {}),
        redactedMaterialCount: liveCompiled.redactedMaterialCount,
        explicitConditions: liveCompiled.explicitConditions,
        ...(storedBrief.brief.shareNote ? { shareNote: storedBrief.brief.shareNote } : {}),
        ...(storedBrief.brief.sharedBy ? { sharedBy: storedBrief.brief.sharedBy } : {}),
      };
      view.sourceAccessFingerprint = liveCompiled.sourceAccessFingerprint;
    }

    return view;
  }

  async function getBrief(context: ExecutionContext, input: GetBriefInput): Promise<DecisionBriefView> {
    assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    let stored: StoredDecisionBrief | undefined;
    if (input.briefId) {
      const found = await briefsRepository.getBrief(context.workspace, input.briefId);
      if (!found || found.decisionId !== decision.id) {
        throw new WorkspaceError("not_found", "Decision brief not found.");
      }
      // Strict reader confidentiality: a brief generated for another user is NEVER returned directly.
      if (found.generatedForUserId !== context.actor.id && context.actor.kind !== "system") {
        throw new WorkspaceError("not_found", "Decision brief not found.");
      }
      stored = found;
    } else {
      stored = await briefsRepository.getLatestBriefForUser(context.workspace, decision.id, context.actor.id);
      if (!stored) {
        throw new WorkspaceError("not_found", "No decision brief has been generated for you yet.");
      }
    }
    return sanitizeBriefOnRead(context, decision, stored);
  }

  async function listBriefs(context: ExecutionContext, input: ListBriefsInput): Promise<DecisionBriefView[]> {
    assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    const rows = await briefsRepository.listBriefsForUser(context.workspace, decision.id, context.actor.id, input.limit ?? 50);
    return Promise.all(rows.map((row) => sanitizeBriefOnRead(context, decision, row)));
  }

  async function shareBrief(context: ExecutionContext, input: ShareBriefInput): Promise<ShareBriefResult> {
    assertMemberAccess(context);
    const recipientUserId = input.recipientUserId.trim();
    if (!recipientUserId) {
      throw new WorkspaceError("invalid_input", "recipientUserId is required.");
    }

    const decision = await requireReadableDecision(context, input.decisionId);
    const sourceBrief = input.briefId
      ? await briefsRepository.getBrief(context.workspace, input.briefId)
      : await briefsRepository.getLatestBriefForUser(context.workspace, decision.id, context.actor.id);

    if (!sourceBrief || sourceBrief.decisionId !== decision.id || (sourceBrief.generatedForUserId !== context.actor.id && context.actor.kind !== "system")) {
      throw new WorkspaceError("not_found", "Source decision brief not found.");
    }

    // Fail closed if workspace membership verification is unbound (never guess recipient role or workspace membership).
    if (!memberships) {
      throw new WorkspaceError(
        "unavailable",
        "Workspace membership verification is unavailable; brief cannot be shared.",
      );
    }

    // Verify recipient belongs to the same workspace (no cross-workspace sharing).
    const memberList = await memberships.of(recipientUserId);
    const membership = memberList.find((m) => m.id === context.workspace);
    if (!membership) {
      throw new WorkspaceError(
        "forbidden",
        "Recipient does not belong to this workspace and cannot receive this decision brief.",
      );
    }
    if (membership.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot receive workspace decision briefs.");
    }
    const recipientRole: ExecutionContext["role"] = membership.role;
    const recipientName = recipientUserId;

    const recipientCtx: ExecutionContext = {
      workspace: context.workspace,
      actor: { kind: "person", id: recipientUserId, name: recipientName },
      role: recipientRole,
      scopes: ["read"],
      channel: context.channel,
      requestId: randomUUID(),
      correlationId: context.correlationId,
    };

    // Refuse cleanly if the recipient lacks read access to the decision itself!
    if (!(await canReadDecision(recipientCtx, decision))) {
      throw new WorkspaceError(
        "forbidden",
        "Recipient does not have read access to this decision; brief cannot be shared.",
      );
    }

    // Regenerate strictly under the recipient's live rights — NEVER copy caller-scoped brief content across privilege boundaries!
    const at = now();
    const sharedAtIso = new Date(at).toISOString();
    const trimmedNote = input.note?.trim() || undefined;
    const recipientCompiled = await compileReaderContext(recipientCtx, decision, sourceBrief.knownAt);

    let recipientContent: DecisionBriefContent;
    let modelUse = sourceBrief.modelUse;
    let modelId = sourceBrief.modelId;

    const readyModel = await resolveReadyModelUse(PROJECT_BRIEF_USE, recipientCtx);
    if (readyModel.ready && sourceBrief.generatedByKind === "model") {
      const synthesized = await synthesizeBriefWithModel(
        recipientCtx,
        decision,
        recipientCompiled,
        readyModel.use,
        sourceBrief.templateKey,
      );
      recipientContent = {
        ...synthesized.content,
        ...(trimmedNote ? { shareNote: trimmedNote, sharedBy: context.actor.id } : { sharedBy: context.actor.id }),
      };
      modelUse = readyModel.use;
      modelId = synthesized.modelId;
    } else {
      // Deterministic recipient-safe synthesis using ONLY recipient-readable options, precedents, sources, and conditions.
      // Never copy caller prose that might have summarized a material restricted from the recipient!
      const optionsAndTradeoffs = buildDeterministicTradeoffs(recipientCompiled);
      const recommendation = buildBaselineRecommendation(decision, recipientCompiled);
      const unknowns = buildBaselineUnknowns(decision, recipientCompiled);
      recipientContent = {
        question: decision.question,
        ...(decision.deadlineAt || decision.time.deadlineAt
          ? { deadlineAt: decision.deadlineAt ?? decision.time.deadlineAt }
          : {}),
        optionsAndTradeoffs,
        ...(recommendation ? { recommendation } : {}),
        citedPrecedents: recipientCompiled.citedPrecedents,
        applicablePoliciesInForce: recipientCompiled.applicablePoliciesInForce,
        sourcesWithKnownAtAndConflicts: recipientCompiled.sourcesWithKnownAtAndConflicts,
        knowledgeConflicts: recipientCompiled.knowledgeConflicts,
        unknowns,
        contextCompletenessGaps: recipientCompiled.contextCompletenessGaps,
        partialOutsideWorkspace: recipientCompiled.partialOutsideWorkspace,
        ...(recipientCompiled.partialContextBanner
          ? { partialContextBanner: recipientCompiled.partialContextBanner }
          : {}),
        redactedMaterialCount: recipientCompiled.redactedMaterialCount,
        explicitConditions: recipientCompiled.explicitConditions,
        ...(trimmedNote ? { shareNote: trimmedNote } : {}),
        sharedBy: context.actor.id,
      };
    }

    const outputId = `brief-${randomUUID()}`;
    const sharedRow = await briefsRepository.atomically(async (store) => {
      const version = await store.nextBriefVersion(context.workspace, decision.id, recipientUserId);
      const row: StoredDecisionBrief = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: decision.id,
        version,
        generatedForUserId: recipientUserId,
        generatedByKind: sourceBrief.generatedByKind,
        modelUse,
        modelId,
        outputId,
        aiLabeled: sourceBrief.aiLabeled,
        knownAt: sourceBrief.knownAt,
        templateKey: sourceBrief.templateKey,
        brief: recipientContent,
        sourceAccessFingerprint: recipientCompiled.sourceAccessFingerprint,
        createdAt: at,
        createdBy: context.actor.id,
      };
      await store.putBrief(row);
      return row;
    });

    await registerBriefFeedbackOutput({
      workspace: context.workspace,
      outputId,
      modelUse,
      modelId,
      recipientUserId,
      knowledgeSources: recipientCompiled.readableSourceIds,
      question: decision.question,
      recommendationSummary: recipientContent.recommendation?.summary,
    });

    if (notifications && recipientUserId !== context.actor.id) {
      await notifications
        .notify(context, {
          recipients: [recipientUserId],
          includeActor: false,
          app: "projects",
          category: "decision",
          key: `projects.brief.shared:${sharedRow.id}`,
          title: { id: "projects.notify.briefShared", params: { question: decision.question } },
          body: {
            id: "projects.notify.briefSharedBody",
            params: { count: recipientContent.redactedMaterialCount },
          },
          link: `/#/projects/${encodeURIComponent(decision.id)}`,
          resource: { type: DECISION_RESOURCE, id: decision.id },
          actor: context.actor.id,
        })
        .catch(() => undefined);
    }

    await events.publish(
      context,
      BRIEF_EVENTS.briefShared,
      {
        briefId: sharedRow.id,
        sourceBriefId: sourceBrief.id,
        decisionId: sharedRow.decisionId,
        recipientUserId,
        sharedBy: context.actor.id,
        regeneratedForRecipient: true,
        noteStored: Boolean(trimmedNote),
        sharedAt: sharedAtIso,
      },
      { subject: sharedRow.decisionId },
    );

    // Return ONLY sharing confirmation metadata to the sharer — NEVER return the recipient's regenerated brief
    // or recipient-specific redaction/precedent counts (eliminates cross-user data exfiltration!).
    return {
      briefId: sharedRow.id,
      decisionId: sharedRow.decisionId,
      recipientUserId,
      regeneratedForRecipient: true,
      sharedAt: sharedAtIso,
      noteStored: Boolean(trimmedNote),
    };
  }

  // ---------------------------------------------------------------------------
  // Rationale at the Moment of Deciding (Z.5, DEC-BP-031)
  // ---------------------------------------------------------------------------

  async function draftRationale(context: ExecutionContext, input: DraftRationaleInput): Promise<DraftRationaleResult> {
    assertMemberAccess(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    const readyModel = await resolveReadyModelUse(PROJECT_RATIONALE_USE, context);
    if (!readyModel.ready) {
      const code = readyModel.availability.state === "not_enabled" ? "not_enabled" : "not_configured";
      throw new WorkspaceError(code, readyModel.availability.reason ?? NO_MODEL_CONFIGURED_REASON);
    }

    const compiled = await compileReaderContext(context, decision, now());

    let selectedOptionTitle: string | undefined;
    let selectedOptionSummary: string | undefined;
    let resolvedVersion = input.optionVersion;
    if (input.optionId && input.optionId !== "none") {
      const opt = compiled.options.find((o) => o.id === input.optionId);
      if (!opt) {
        throw new WorkspaceError("invalid_input", "Referenced option does not belong to this decision.");
      }
      resolvedVersion = input.optionVersion ?? opt.currentVersion;
      const ver = opt.versions.find((v) => v.version === resolvedVersion) ?? opt.versions.at(-1);
      selectedOptionTitle = opt.title;
      selectedOptionSummary = ver?.summary;
    }

    const modelSvc = options.models?.();
    if (!modelSvc) {
      throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
    }

    const promptContext = {
      question: decision.question,
      selectedOption: selectedOptionTitle
        ? { optionId: input.optionId, optionVersion: resolvedVersion, title: selectedOptionTitle, summary: selectedOptionSummary }
        : null,
      options: compiled.options.map((o) => ({ title: o.title, currentVersion: o.currentVersion })),
      readableSources: compiled.sourcesWithKnownAtAndConflicts.map((s) => s.title),
      explicitConditions: compiled.explicitConditions.map((c) => c.conditionText),
      evidenceSummaries: compiled.readableEvidenceSummaries.slice(0, 10),
    };

    const generated = await modelSvc.generate(
      {
        use: readyModel.use,
        authorize: async () => {
          await requireEditableDecision(context, decision.id);
          for (const m of compiled.readableMaterials) {
            if (!(await canReadStoredMaterial(context, m))) {
              throw new WorkspaceError("forbidden", "Material access changed before rationale drafting.");
            }
          }
        },
        messages: [
          {
            role: "system",
            content:
              "Draft one or two concise, plain sentences explaining the rationale for this workspace decision using ONLY the authorized context provided. " +
              "Do not add headings, bullet lists, or markdown fences.",
          },
          {
            role: "user",
            content: JSON.stringify(promptContext),
          },
        ],
        maxOutputTokens: 220,
      },
      context,
    );

    const rawText = generated.text.trim();
    const rationaleText =
      rawText && rawText.length >= 12
        ? rawText.slice(0, 1200)
        : selectedOptionTitle
          ? `Selected ${selectedOptionTitle}${resolvedVersion ? ` (v${resolvedVersion})` : ""} for "${decision.question}" based on the reviewed options and authorized materials.`
          : `Recorded decision on "${decision.question}" after reviewing the available options and supporting materials.`;

    const outputId = `rationale-${randomUUID()}`;
    const modelId = generated.source?.model ?? "configured-model";
    const generatedAt = new Date(now()).toISOString();

    await options.aiFeedback?.()?.registerOutput({
      workspace: context.workspace,
      outputId,
      outputKind: "auto_summary",
      app: "projects",
      useId: readyModel.use,
      modelId,
      skillId: DECISION_BRIEF_SKILL_ID,
      knowledgeSources: compiled.readableSourceIds.slice(0, 25),
      recipientUserId: context.actor.id,
      outputText: rationaleText,
    }).catch(() => undefined);

    return {
      decisionId: decision.id,
      ...(input.optionId ? { optionId: input.optionId } : {}),
      ...(resolvedVersion !== undefined ? { optionVersion: resolvedVersion } : {}),
      rationaleText,
      draftedByModel: true,
      aiLabel: "AI-generated",
      modelUse: readyModel.use,
      modelId,
      outputId,
      generatedAt,
    };
  }

  async function recordDecidedRationaleInternal(
    context: ExecutionContext,
    decision: StoredDecision,
    input: {
      rationaleText: string;
      draftedByModel: boolean;
      outputId?: string;
      editedByUser: boolean;
      validFromMs: number;
    },
  ): Promise<DecisionRationaleVersionView> {
    const text = input.rationaleText.trim();
    const at = now();
    const version = await briefsRepository.atomically(async (store) => {
      await store.closeActiveRationaleVersions(decision.workspaceId, decision.id, at);
      const nextVer = await store.nextRationaleVersion(decision.workspaceId, decision.id);
      const row: StoredDecisionRationaleVersion = {
        id: randomUUID(),
        workspaceId: decision.workspaceId,
        decisionId: decision.id,
        version: nextVer,
        rationaleText: text,
        draftedByModel: input.draftedByModel,
        outputId: input.outputId?.trim() || null,
        editedByUser: input.editedByUser,
        authorId: context.actor.id,
        validFrom: input.validFromMs,
        validTo: null,
        recordedAt: at,
        supersededAt: null,
      };
      await store.insertRationaleVersion(row);
      return row;
    });

    await events.publish(
      context,
      BRIEF_EVENTS.rationaleRecorded,
      {
        rationaleVersionId: version.id,
        decisionId: version.decisionId,
        version: version.version,
        draftedByModel: version.draftedByModel,
        editedByUser: version.editedByUser,
        showInlineAiMark: version.draftedByModel && !version.editedByUser,
        authorId: version.authorId,
        recordedAt: new Date(version.recordedAt).toISOString(),
      },
      { subject: version.decisionId },
    );

    return materializeRationaleVersion(version);
  }

  async function recordRationale(
    context: ExecutionContext,
    input: RecordRationaleInput,
  ): Promise<DecisionRationaleVersionView> {
    assertMemberAccess(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    const rationaleText = input.rationaleText.trim();
    if (!rationaleText) {
      throw new WorkspaceError("invalid_input", "rationaleText must not be empty.");
    }
    const at = now();
    const validFromMs = parseIsoMs(input.validFrom, "validFrom") ?? at;

    const outsideAgent = isOutsideAgentContext(context);
    if (outsideAgent && input.editedByUser === true) {
      throw new WorkspaceError(
        "forbidden",
        "Only a signed-in human person may mark AI-drafted rationale as edited by a person (Requirement W.2).",
      );
    }

    // Check prior version so editing an AI-drafted rationale by a human person automatically clears the W.2 inline mark!
    const existing = await briefsRepository.listRationaleVersions(context.workspace, decision.id, {
      includeSuperseded: false,
    });
    const prev = existing[0];
    const draftedByModel = outsideAgent ? true : (input.draftedByModel ?? prev?.draftedByModel ?? false);
    const editedByUser = outsideAgent
      ? false
      : (input.editedByUser ?? (Boolean(prev) || (draftedByModel && !input.draftedByModel)));
    const outputId = input.outputId ?? prev?.outputId ?? undefined;

    const saved = await recordDecidedRationaleInternal(context, decision, {
      rationaleText,
      draftedByModel,
      outputId,
      editedByUser,
      validFromMs,
    });

    // Keep projects.rationale and W.2 inline AI mark (`rationaleDraftedByAi`) synchronized atomically.
    await projectRecordsRepository.atomically(async (store) => {
      const fresh = await store.getDecision(context.workspace, decision.id);
      if (!fresh) throw new WorkspaceError("not_found", "Decision not found.");
      await store.putDecision({
        ...fresh,
        rationale: rationaleText,
        rationaleDraftedByAi: saved.showInlineAiMark,
        version: fresh.version + 1,
        updatedAt: at,
      });
    });

    return saved;
  }

  async function getRationaleHistory(
    context: ExecutionContext,
    input: RationaleHistoryInput,
  ): Promise<DecisionRationaleVersionView[]> {
    assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    const asOf = parseIsoMs(input.asOf, "asOf");
    const knownAt = parseIsoMs(input.knownAt, "knownAt");
    const rows = await briefsRepository.listRationaleVersions(context.workspace, decision.id, {
      ...(asOf !== undefined ? { asOf } : {}),
      ...(knownAt !== undefined ? { knownAt } : {}),
      // When querying valid-time `asOf` without `knownAt`, default to includeSuperseded=true so historical valid versions are returned!
      includeSuperseded: input.includeSuperseded ?? (knownAt === undefined),
    });
    return rows.map(materializeRationaleVersion);
  }

  return {
    briefGenerateAvailability,
    rationaleDraftAvailability,
    generateBrief,
    getBrief,
    listBriefs,
    shareBrief,
    draftRationale,
    recordRationale,
    recordDecidedRationaleInternal,
    getRationaleHistory,
  };
}
