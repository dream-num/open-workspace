import { randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ContextGap,
  DecisionScope,
  DecisionState,
  GradedOutcomeState,
} from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import { isModelConfigured, type ModelService } from "@open-workspace/server-core/models";
import {
  materializeCondition,
  scopeLabelFor,
  type ConditionWatchStatus,
  type DecisionBriefsRepository,
  type DecisionConditionView,
  type DecisionPrecedentMatch,
  type StoredDecisionCondition,
} from "./brief-repository.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { ProjectRecordsRepository, StoredDecision, StoredDecisionMaterial } from "./repository.ts";
import {
  DEFAULT_RENEWAL_LEAD_DAYS,
  evaluateValidityAt,
  type DecisionTimeRepository,
} from "./time-service.ts";

/*
 * BP75 — Rights-Filtered Precedent Search (Z.6, DEC-BP-032) & Z.17 E.5 Explicit Conditions /
 * Scope Labels / Recurring One-Off Exception Counter (DEC-BP-105, DEC-AT-103).
 *
 * Dual-mode ranking (P.3):
 *   - With a configured model: semantic similarity (embedding cosine when `knowledge.embedding`
 *     is ready, or semantic concept/stem + entity + type + recency scoring) (`rankingMode: "semantic"`).
 *   - Without any configured model: deterministic type + entity + keyword + recency ranking
 *     making ZERO model calls (`rankingMode: "deterministic"`).
 *
 * Confidentiality & E.5 invariants:
 *   - Every candidate decision is checked against caller's live decision read rights.
 *   - Every material and evidence item on a candidate is checked against live source read rights
 *     so unreadable sources never leak into precedents or conditions.
 *   - Every `this_case_only` decision carries `scopeLabel: "one-off: this case only"`,
 *     `isStandingPolicy: false`, and an explicit caution note so briefs/Copilot NEVER present a
 *     one-off exception as standing policy.
 */

export const CONDITION_ADDED_EVENT = "projects.condition.added";

const ONE_OFF_CAUTION_NOTE = "One-off exception (this case only) — do not treat as standing policy";
const DEFAULT_EXCEPTION_WINDOW_DAYS = 90;
const DEFAULT_EXCEPTION_THRESHOLD = 3;

const WATCHABLE_PATTERNS: readonly RegExp[] = [
  /\b(pay|paid|payment|prepay|prepaid|advance|invoice|deposit|settlement|wire)\b/i,
  /\b(before|until|by\s+\d{4}|deadline|expir|within\s+\d+|days?|weeks?|months?|quarter|annual|full\s+year)\b/i,
  /\b(above|below|under|over|at\s+least|at\s+most|cap|limit|threshold|margin|rate|price|discount)\b/i,
  /\d+\s*(%|usd|eur|cny|gbp|\$|€|¥)/i,
];

export function detectWatchableCondition(conditionText: string, effectiveUntil?: string | null): boolean {
  if (effectiveUntil) return true;
  return WATCHABLE_PATTERNS.some((pattern) => pattern.test(conditionText));
}

function normalizeTerms(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[\s,.;:!?/\\()[\]{}"'`]+/u)
        .map((token) => token.replace(/[^\p{L}\p{N}_%-]/gu, ""))
        .filter((token) => token.length >= 2),
    ),
  ];
}

function conceptStem(token: string): string {
  if (token.length <= 4) return token;
  return token
    .replace(/(ing|tion|sion|ment|ness|able|ible|ized|ised|ed|es|s)$/u, "")
    .slice(0, 12);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

function parseTimestampMs(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new WorkspaceError("invalid_input", `${label} must be a valid ISO-8601 timestamp.`);
  }
  return parsed;
}

function deriveGradedOutcome(
  d: StoredDecision,
  stateAtKnownAt: DecisionState,
  knownAtMs?: number,
): GradedOutcomeState | undefined {
  if (
    knownAtMs !== undefined &&
    (stateAtKnownAt === "open" || stateAtKnownAt === "preparing" || stateAtKnownAt === "ready")
  ) {
    return undefined;
  }
  if (d.outcomeSteps.length > 0) {
    const eligible = knownAtMs === undefined
      ? d.outcomeSteps
      : d.outcomeSteps.filter((s) => {
          if (!s.recordedAt) return false;
          const recMs = Date.parse(s.recordedAt);
          return Number.isFinite(recMs) && recMs <= knownAtMs;
        });
    const reached = [...eligible].reverse().find((s) => s.status === "completed" && s.gradedOutcome !== "unknown");
    if (reached) return reached.gradedOutcome;
  }
  return undefined;
}

function extractDecisionEntities(d: StoredDecision, materials: readonly StoredDecisionMaterial[]): Set<string> {
  const entities = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === "string" && val.trim()) entities.add(val.trim().toLowerCase());
  };
  add(d.projectId);
  add(d.departmentId);
  add(d.typeId);
  if (d.fields) {
    for (const [key, val] of Object.entries(d.fields)) {
      if (typeof val === "string") add(val);
      else if (Array.isArray(val)) {
        for (const entry of val) if (typeof entry === "string") add(entry);
      } else if (key.toLowerCase().includes("entity") && val && typeof val === "object") {
        for (const nested of Object.values(val as Record<string, unknown>)) add(nested);
      }
    }
  }
  for (const m of materials) {
    add(m.pinned?.resource.id);
    add(m.externalRecord?.recordId);
  }
  return entities;
}

export interface PrecedentSearchInput {
  query: string;
  typeId?: string;
  projectId?: string;
  entityIds?: string[];
  knownAt?: string;
  inForceAsOf?: string;
  scope?: DecisionScope;
  excludeDecisionId?: string;
  limit?: number;
}

export interface PrecedentSearchResult {
  precedents: DecisionPrecedentMatch[];
  rankingMode: "semantic" | "deterministic";
  totalScanned: number;
}

export interface AddConditionInput {
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
  conditionText: string;
  watchable?: boolean;
  watchStatus?: ConditionWatchStatus;
  sourceEvidenceId?: string;
  scope?: DecisionScope;
  effectiveUntil?: string;
  policyId?: string;
}

export interface ListConditionsInput {
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
  knownAt?: string;
  includeSuperseded?: boolean;
  watchableOnly?: boolean;
}

export interface ExceptionCountInput {
  policyId: string;
  windowDays?: number;
  threshold?: number;
}

export interface ExceptionCountResult {
  policyId: string;
  oneOffCount: number;
  standingExceptionCount: number;
  windowDays: number;
  threshold: number;
  reviewRecommended: boolean;
  proposalPrompt?: string;
  decisionIds: string[];
}

export interface PrecedentServiceOptions {
  projectRecordsRepository: ProjectRecordsRepository;
  briefsRepository: DecisionBriefsRepository;
  timeRepository?: DecisionTimeRepository;
  evidenceService?: Pick<DecisionEvidenceService, "listEvidenceDetailed">;
  events: Events;
  models?: () => ModelService | undefined;
  canReadDecision: (context: ExecutionContext, decision: StoredDecision) => Promise<boolean>;
  canReadStoredMaterial: (
    context: ExecutionContext,
    material: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
  ) => Promise<boolean>;
  requireReadableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  requireEditableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  now?: () => number;
}

export interface PrecedentService {
  searchPrecedents(context: ExecutionContext, input: PrecedentSearchInput): Promise<PrecedentSearchResult>;
  searchPrecedentsForPort(
    context: ExecutionContext,
    input: {
      query: string;
      typeId?: string;
      projectId?: string;
      entityIds?: string[];
      knownAt?: string;
      limit?: number;
    },
  ): Promise<DecisionPrecedentMatch[]>;
  addCondition(context: ExecutionContext, input: AddConditionInput): Promise<DecisionConditionView>;
  listConditions(context: ExecutionContext, input: ListConditionsInput): Promise<DecisionConditionView[]>;
  syncConditionsFromDecision(
    context: ExecutionContext,
    decision: StoredDecision,
    optionId: string | null,
    optionVersion: number | null,
    conditionTexts: readonly string[],
    scope: DecisionScope,
    policyId?: string,
  ): Promise<DecisionConditionView[]>;
  countPolicyExceptions(context: ExecutionContext, input: ExceptionCountInput): Promise<ExceptionCountResult>;
}

export function createPrecedentService(options: PrecedentServiceOptions): PrecedentService {
  const {
    projectRecordsRepository,
    briefsRepository,
    timeRepository,
    evidenceService,
    events,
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

  async function collectStructuredConditions(
    context: ExecutionContext,
    decision: StoredDecision,
    filter: {
      optionId?: string;
      optionVersion?: number;
      knownAtMs?: number;
      includeSuperseded?: boolean;
      watchableOnly?: boolean;
    } = {},
  ): Promise<DecisionConditionView[]> {
    const knownAtMs = filter.knownAtMs;
    const knownAtIso = knownAtMs !== undefined ? new Date(knownAtMs).toISOString() : undefined;

    const rawStored = await briefsRepository.listConditions(decision.workspaceId, decision.id, {
      optionId: filter.optionId,
      optionVersion: filter.optionVersion,
      includeSuperseded: knownAtMs !== undefined ? true : filter.includeSuperseded,
      watchableOnly: filter.watchableOnly,
    });

    // Apply bitemporal knownAt filtering on stored decision_conditions (never leak post-knownAt conditions).
    const stored = knownAtMs === undefined
      ? rawStored
      : rawStored.filter(
          (c) =>
            c.createdAt <= knownAtMs &&
            (filter.includeSuperseded || c.supersededAt === null || c.supersededAt > knownAtMs),
        );

    // Fetch live-checked evidence ONCE for both:
    //  (a) source-evidence readability enforcement on stored conditions with `sourceEvidenceId` (fail-closed!),
    //  (b) merging readable evidence items of kind `condition` or stance `agree_with_conditions`.
    let evidenceEntries: Awaited<ReturnType<NonNullable<typeof evidenceService>["listEvidenceDetailed"]>>["entries"] | undefined;
    const evidenceById = new Map<
      string,
      Awaited<ReturnType<NonNullable<typeof evidenceService>["listEvidenceDetailed"]>>["entries"][number]
    >();
    if (evidenceService) {
      try {
        const listed = await evidenceService.listEvidenceDetailed(context, {
          decisionId: decision.id,
          ...(knownAtIso ? { knownAt: knownAtIso } : {}),
          includeSuperseded: Boolean(filter.includeSuperseded),
        });
        evidenceEntries = listed.entries;
        for (const entry of listed.entries) {
          evidenceById.set(entry.item.id, entry);
        }
      } catch {
        // Fail closed: if evidence lookup fails, omit evidence-backed conditions.
        evidenceEntries = undefined;
      }
    }

    const out: DecisionConditionView[] = [];
    for (const row of stored) {
      if (row.sourceEvidenceId) {
        // Fail CLOSED: omit any stored condition whose source evidence is missing, redacted, or rejected for this caller.
        if (!evidenceEntries) continue;
        const evEntry = evidenceById.get(row.sourceEvidenceId);
        if (!evEntry || evEntry.redacted || evEntry.item.assertion === "rejected") continue;
      }
      out.push(materializeCondition(row));
    }
    const seenTexts = new Set(out.map((c) => c.conditionText.trim().toLowerCase()));

    // Merge readable evidence items of kind `condition` or stance `agree_with_conditions` (fail-closed source rights!)
    if (evidenceEntries) {
      for (const entry of evidenceEntries) {
        if (entry.redacted) continue;
        const ev = entry.item;
        if (ev.assertion === "rejected") continue;
        if (filter.optionId && ev.optionId !== filter.optionId) continue;
        if (filter.optionVersion !== undefined && ev.optionVersion !== filter.optionVersion) continue;
        const isCondEv = ev.kind === "condition" || ev.stance === "agree_with_conditions" || (ev.conditions?.length ?? 0) > 0;
        if (!isCondEv) continue;
        const texts = ev.conditions?.length ? ev.conditions : ev.summary ? [ev.summary] : [];
        for (const rawText of texts) {
          const text = rawText.trim();
          if (!text || seenTexts.has(text.toLowerCase())) continue;
          const watchable = detectWatchableCondition(text, decision.time.effectiveUntil);
          if (filter.watchableOnly && !watchable) continue;
          seenTexts.add(text.toLowerCase());
          const scope = ev.scope ?? decision.scope;
          out.push({
            id: `ev:${ev.id}:${seenTexts.size}`,
            workspaceId: decision.workspaceId,
            decisionId: decision.id,
            ...(ev.optionId ? { optionId: ev.optionId } : {}),
            ...(ev.optionVersion !== undefined ? { optionVersion: ev.optionVersion } : {}),
            conditionText: text,
            watchable,
            watchStatus: watchable ? "watching" : "unwatched",
            sourceEvidenceId: ev.id,
            scope,
            scopeLabel: scopeLabelFor(scope),
            ...(decision.time.effectiveUntil ? { effectiveUntil: decision.time.effectiveUntil } : {}),
            ...(decision.policiesApplied[0]?.policyId ? { policyId: decision.policiesApplied[0].policyId } : {}),
            createdAt: ev.recordedAt,
            createdBy: ev.authorId,
          });
        }
      }
    }

    // Merge any legacy free-text conditions stored directly on the decision record, respecting knownAt.
    const decidedMs = decision.decidedAt ? Date.parse(decision.decidedAt) : NaN;
    const legacyEligibleAtKnownAt =
      knownAtMs === undefined ||
      (Number.isFinite(decidedMs) ? decidedMs <= knownAtMs : decision.updatedAt <= knownAtMs);

    if (legacyEligibleAtKnownAt && (!filter.optionId || filter.optionId === decision.chosenOptionId)) {
      for (const rawText of decision.conditions) {
        const text = rawText.trim();
        if (!text || seenTexts.has(text.toLowerCase())) continue;
        const watchable = detectWatchableCondition(text, decision.time.effectiveUntil);
        if (filter.watchableOnly && !watchable) continue;
        seenTexts.add(text.toLowerCase());
        const policyId = decision.exceptions[0]?.policyId ?? decision.policiesApplied[0]?.policyId;
        out.push({
          id: `dec:${decision.id}:${seenTexts.size}`,
          workspaceId: decision.workspaceId,
          decisionId: decision.id,
          ...(decision.chosenOptionId && decision.chosenOptionId !== "none" ? { optionId: decision.chosenOptionId } : {}),
          ...(decision.chosenOptionVersion !== null ? { optionVersion: decision.chosenOptionVersion } : {}),
          conditionText: text,
          watchable,
          watchStatus: watchable ? "watching" : "unwatched",
          scope: decision.scope,
          scopeLabel: scopeLabelFor(decision.scope),
          ...(decision.time.effectiveUntil ? { effectiveUntil: decision.time.effectiveUntil } : {}),
          ...(policyId ? { policyId } : {}),
          createdAt: decision.decidedAt ?? new Date(decision.updatedAt).toISOString(),
          createdBy: decision.decidedBy ?? decision.ownerId,
        });
      }
    }

    return out;
  }

  async function addCondition(context: ExecutionContext, input: AddConditionInput): Promise<DecisionConditionView> {
    assertMemberAccess(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    const conditionText = input.conditionText.trim();
    if (!conditionText) {
      throw new WorkspaceError("invalid_input", "conditionText must not be empty.");
    }

    let resolvedOptionId: string | null = null;
    let resolvedOptionVersion: number | null = null;
    if (input.optionId) {
      const opt = await projectRecordsRepository.getOption(context.workspace, input.optionId);
      if (!opt || opt.decisionId !== decision.id) {
        throw new WorkspaceError("invalid_input", "Referenced option does not belong to this decision.");
      }
      resolvedOptionId = opt.id;
      resolvedOptionVersion = input.optionVersion ?? opt.currentVersion;
    }

    const sourceEvidenceId = input.sourceEvidenceId?.trim() || null;
    if (sourceEvidenceId) {
      if (!evidenceService) {
        throw new WorkspaceError("unavailable", "Evidence verification is unavailable; cannot bind sourceEvidenceId.");
      }
      const evList = await evidenceService.listEvidenceDetailed(context, {
        decisionId: decision.id,
        includeSuperseded: false,
      });
      const match = evList.entries.find((e) => e.item.id === sourceEvidenceId);
      if (!match) {
        throw new WorkspaceError("not_found", "Referenced sourceEvidenceId does not exist on this decision.");
      }
      if (match.redacted) {
        throw new WorkspaceError("forbidden", "You do not have read access to the referenced source evidence.");
      }
      if (match.item.assertion === "rejected") {
        throw new WorkspaceError("invalid_input", "Cannot link a condition to rejected evidence.");
      }
    }

    const effectiveUntilMs = parseTimestampMs(input.effectiveUntil, "effectiveUntil");
    const scope: DecisionScope = input.scope ?? decision.scope;
    const watchable = input.watchable !== undefined
      ? Boolean(input.watchable)
      : detectWatchableCondition(conditionText, input.effectiveUntil ?? decision.time.effectiveUntil);
    const watchStatus: ConditionWatchStatus = input.watchStatus ?? (watchable ? "watching" : "unwatched");
    const at = now();

    const stored: StoredDecisionCondition = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: decision.id,
      optionId: resolvedOptionId,
      optionVersion: resolvedOptionVersion,
      conditionText,
      watchable,
      watchStatus,
      sourceEvidenceId,
      scope,
      effectiveUntil: effectiveUntilMs ?? null,
      policyId: input.policyId?.trim() || decision.exceptions[0]?.policyId || decision.policiesApplied[0]?.policyId || null,
      createdAt: at,
      createdBy: context.actor.id,
      supersededAt: null,
    };

    await briefsRepository.putCondition(stored);

    // Keep decision's summary conditions array in sync atomically ONLY for non-evidence-scoped conditions
    // (evidence-backed conditions stay strictly inside `decision_conditions` so live source-evidence ACL redaction applies!).
    if (!sourceEvidenceId) {
      await projectRecordsRepository.atomically(async (store) => {
        const fresh = await store.getDecision(context.workspace, decision.id);
        if (!fresh) return;
        const hasText = fresh.conditions.some((c) => c.trim().toLowerCase() === conditionText.toLowerCase());
        if (!hasText) {
          await store.putDecision({
            ...fresh,
            conditions: [...fresh.conditions, conditionText],
            version: fresh.version + 1,
            updatedAt: at,
          });
        }
      });
    }

    await events.publish(
      context,
      CONDITION_ADDED_EVENT,
      {
        conditionId: stored.id,
        decisionId: stored.decisionId,
        ...(stored.optionId ? { optionId: stored.optionId } : {}),
        ...(stored.optionVersion !== null ? { optionVersion: stored.optionVersion } : {}),
        conditionText: stored.conditionText,
        watchable: stored.watchable,
        watchStatus: stored.watchStatus,
        scope: stored.scope,
        scopeLabel: scopeLabelFor(stored.scope),
        ...(stored.policyId ? { policyId: stored.policyId } : {}),
      },
      { subject: stored.decisionId },
    );

    return materializeCondition(stored);
  }

  async function listConditions(context: ExecutionContext, input: ListConditionsInput): Promise<DecisionConditionView[]> {
    assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    const knownAtMs = parseTimestampMs(input.knownAt, "knownAt");
    return collectStructuredConditions(context, decision, {
      optionId: input.optionId,
      optionVersion: input.optionVersion,
      knownAtMs,
      includeSuperseded: input.includeSuperseded,
      watchableOnly: input.watchableOnly,
    });
  }

  async function syncConditionsFromDecision(
    context: ExecutionContext,
    decision: StoredDecision,
    optionId: string | null,
    optionVersion: number | null,
    conditionTexts: readonly string[],
    scope: DecisionScope,
    policyId?: string,
  ): Promise<DecisionConditionView[]> {
    if (!conditionTexts.length) return [];
    const existing = await briefsRepository.listConditions(decision.workspaceId, decision.id, { includeSuperseded: false });
    const existingSet = new Set(existing.map((c) => c.conditionText.trim().toLowerCase()));
    const created: DecisionConditionView[] = [];
    const at = now();
    const effectivePolicyId = policyId ?? decision.exceptions[0]?.policyId ?? decision.policiesApplied[0]?.policyId ?? null;
    const effectiveUntilMs = decision.time.effectiveUntil ? Date.parse(decision.time.effectiveUntil) : NaN;

    for (const raw of conditionTexts) {
      const text = raw.trim();
      if (!text || existingSet.has(text.toLowerCase())) continue;
      existingSet.add(text.toLowerCase());
      const watchable = detectWatchableCondition(text, decision.time.effectiveUntil);
      const row: StoredDecisionCondition = {
        id: randomUUID(),
        workspaceId: decision.workspaceId,
        decisionId: decision.id,
        optionId: optionId && optionId !== "none" ? optionId : null,
        optionVersion: optionId && optionId !== "none" ? optionVersion : null,
        conditionText: text,
        watchable,
        watchStatus: watchable ? "watching" : "unwatched",
        sourceEvidenceId: null,
        scope,
        effectiveUntil: Number.isFinite(effectiveUntilMs) ? effectiveUntilMs : null,
        policyId: effectivePolicyId,
        createdAt: at,
        createdBy: context.actor.id,
        supersededAt: null,
      };
      await briefsRepository.putCondition(row);
      created.push(materializeCondition(row));
    }
    return created;
  }

  async function searchPrecedents(context: ExecutionContext, input: PrecedentSearchInput): Promise<PrecedentSearchResult> {
    assertMemberAccess(context);
    const knownAtMs = parseTimestampMs(input.knownAt, "knownAt");
    const inForceAsOfMs = parseTimestampMs(input.inForceAsOf, "inForceAsOf");
    const requestedEntities = new Set((input.entityIds ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const queryValidityMs = inForceAsOfMs ?? knownAtMs ?? now();

    const timeMetaByDecision = new Map<string, Awaited<ReturnType<DecisionTimeRepository["listAll"]>>[number]>();
    if (timeRepository) {
      for (const row of await timeRepository.listAll(context.workspace)) {
        timeMetaByDecision.set(row.decisionId, row);
      }
    }

    const modelSvc = options.models?.();
    const hasConfiguredModel = await isModelConfigured(modelSvc, context.workspace);
    const rankingMode: "semantic" | "deterministic" = hasConfiguredModel ? "semantic" : "deterministic";

    // Paginate through all workspace decisions to guarantee caller-readable precedents are never hidden behind newer unreadable ones.
    const allCandidates: StoredDecision[] = [];
    let cursorUpdatedAt: number | undefined;
    let cursorId: string | undefined;
    for (let page = 0; page < 10; page++) {
      const batch = await projectRecordsRepository.listDecisions(context.workspace, {
        ...(input.typeId ? { typeId: input.typeId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(cursorUpdatedAt !== undefined && cursorId !== undefined
          ? { beforeUpdatedAt: cursorUpdatedAt, beforeId: cursorId }
          : {}),
        limit: 200,
      });
      if (batch.length === 0) break;
      allCandidates.push(...batch);
      if (batch.length < 200) break;
      const last = batch[batch.length - 1]!;
      cursorUpdatedAt = last.updatedAt;
      cursorId = last.id;
    }

    const queryText = input.query.trim();
    const queryTerms = normalizeTerms(queryText);
    const queryStems = new Set(queryTerms.map(conceptStem));

    interface PreparedCandidate {
      decision: StoredDecision;
      searchableText: string;
      chosenOptionTitle?: string;
      rationale?: string;
      conditions: DecisionConditionView[];
      policyIds: string[];
      redactedMaterialCount: number;
      knownGaps: ContextGap[];
      readableMaterialsCount: number;
      outsideReferencesCount: number;
      entityHits: number;
      inForceAtKnownAt?: boolean;
      inForceAtQueryTime: boolean;
      effectiveFrom?: string;
      effectiveUntil?: string;
      supersedesDecisionId?: string;
      supersededByDecisionId?: string;
      decidedAtAtKnownAt?: string;
      stateAtKnownAt: DecisionState;
    }

    const decisionById = new Map<string, StoredDecision>();
    for (const c of allCandidates) decisionById.set(c.id, c);

    const readableCandidates: PreparedCandidate[] = [];
    for (const d of allCandidates) {
      if (input.excludeDecisionId && d.id === input.excludeDecisionId) continue;
      if (input.scope && d.scope !== input.scope) continue;
      if (knownAtMs !== undefined && d.createdAt > knownAtMs) continue;

      // Live decision read rights check — fail closed!
      if (!(await canReadDecision(context, d))) continue;

      const [rawOpts, rawVersions, allMaterials, conditions] = await Promise.all([
        projectRecordsRepository.listOptions(d.workspaceId, d.id),
        projectRecordsRepository.listOptionVersions(d.workspaceId, d.id),
        projectRecordsRepository.listMaterials(d.workspaceId, d.id),
        collectStructuredConditions(context, d, { includeSuperseded: false, knownAtMs }),
      ]);

      const opts = knownAtMs === undefined ? rawOpts : rawOpts.filter((o) => o.createdAt <= knownAtMs);
      const versions = knownAtMs === undefined ? rawVersions : rawVersions.filter((v) => v.createdAt <= knownAtMs);
      const rawMaterials = knownAtMs === undefined ? allMaterials : allMaterials.filter((m) => m.addedAt <= knownAtMs);

      // Live material read rights check — never leak titles or anchors of unreadable sources!
      const readableMaterials: StoredDecisionMaterial[] = [];
      let redactedMaterialCount = 0;
      let outsideReferencesCount = 0;
      const knownGaps: ContextGap[] = [];
      for (const m of rawMaterials) {
        const readable = await canReadStoredMaterial(context, m);
        if (readable) {
          readableMaterials.push(m);
          if (m.kind === "outside_record" || m.externalRecord) outsideReferencesCount += 1;
        } else {
          redactedMaterialCount += 1;
          knownGaps.push({
            kind: "unreadable_material",
            description: "One attached material is restricted under your current access permissions.",
            source: m.id,
          });
        }
      }

      // Check requested entity filter against readable entities only!
      const decisionEntities = extractDecisionEntities(d, readableMaterials);
      let entityHits = 0;
      if (requestedEntities.size > 0) {
        for (const reqEnt of requestedEntities) {
          if (decisionEntities.has(reqEnt)) entityHits += 1;
        }
        if (entityHits === 0) continue;
      }

      // Evaluate bitemporal state & rationale as known at `knownAt` (BP68).
      let stateAtKnownAt: DecisionState = d.state;
      let decidedAtAtKnownAt: string | undefined = d.decidedAt ?? undefined;
      let rationaleAtKnownAt: string | undefined = d.rationale ?? undefined;
      let inForceAtKnownAt: boolean | undefined;

      if (knownAtMs !== undefined) {
        const decidedMs = d.decidedAt ? Date.parse(d.decidedAt) : NaN;
        if (Number.isFinite(decidedMs) && decidedMs > knownAtMs) {
          stateAtKnownAt = "ready";
          decidedAtAtKnownAt = undefined;
          rationaleAtKnownAt = undefined;
        } else {
          const hist = await briefsRepository.listRationaleVersions(d.workspaceId, d.id, { knownAt: knownAtMs });
          if (hist.length > 0) {
            rationaleAtKnownAt = hist[0]!.rationaleText;
          } else {
            // Never fall back to post-knownAt d.rationale when rationale versions exist only after knownAtMs!
            const anyHist = await briefsRepository.listRationaleVersions(d.workspaceId, d.id, { includeSuperseded: true });
            if (anyHist.length > 0) {
              rationaleAtKnownAt = undefined;
            } else if (Number.isFinite(decidedMs)) {
              rationaleAtKnownAt = decidedMs <= knownAtMs ? (d.rationale ?? undefined) : undefined;
            } else {
              rationaleAtKnownAt = d.updatedAt <= knownAtMs ? (d.rationale ?? undefined) : undefined;
            }
          }
        }
        const effFromMs = d.time.effectiveFrom ? Date.parse(d.time.effectiveFrom) : decidedMs;
        const effUntilMs = d.time.effectiveUntil ? Date.parse(d.time.effectiveUntil) : NaN;
        if (Number.isFinite(effFromMs)) {
          const started = effFromMs <= knownAtMs;
          const notEnded = !Number.isFinite(effUntilMs) || effUntilMs >= knownAtMs;
          inForceAtKnownAt = started && notEnded;
        }
      }

      // BP83-Lite: Resolve validity window & supersession chain at `queryValidityMs` (`inForceAsOf ?? knownAt ?? now()`).
      const timeMeta = timeMetaByDecision.get(d.id);
      const effFromMsResolved = timeMeta
        ? timeMeta.effectiveFrom
        : (d.time.effectiveFrom && Number.isFinite(Date.parse(d.time.effectiveFrom)) ? Date.parse(d.time.effectiveFrom) : null);
      const effUntilMsResolved = timeMeta
        ? timeMeta.effectiveUntil
        : (d.time.effectiveUntil && Number.isFinite(Date.parse(d.time.effectiveUntil)) ? Date.parse(d.time.effectiveUntil) : null);
      const supersedesDecisionId = (timeMeta ? timeMeta.supersedesDecisionId : d.time.supersedesDecisionId) ?? undefined;
      const rawSupersededByDecisionId =
        (timeMeta ? timeMeta.supersededByDecisionId : d.time.supersededByDecisionId) ?? undefined;

      // Always resolve superseder even if it was excluded by typeId/projectId/excludeDecisionId filters!
      let nextDec: StoredDecision | undefined;
      let nextMeta: Awaited<ReturnType<DecisionTimeRepository["listAll"]>>[number] | undefined;
      if (rawSupersededByDecisionId) {
        nextMeta = timeMetaByDecision.get(rawSupersededByDecisionId);
        nextDec =
          decisionById.get(rawSupersededByDecisionId) ??
          (await projectRecordsRepository.getDecision(d.workspaceId, rawSupersededByDecisionId));
      }

      // Bitemporal `knownAt` guard: never leak or apply a superseding decision recorded/decided AFTER `knownAtMs`!
      let supersededByDecisionId = rawSupersededByDecisionId;
      if (rawSupersededByDecisionId && knownAtMs !== undefined) {
        const nextDecidedMs = nextDec?.decidedAt ? Date.parse(nextDec.decidedAt) : NaN;
        const supersederKnownAt = Boolean(
          nextDec &&
            nextDec.createdAt <= knownAtMs &&
            (!Number.isFinite(nextDecidedMs) || nextDecidedMs <= knownAtMs),
        );
        if (!supersederKnownAt) {
          supersededByDecisionId = undefined;
        }
      }

      const resolveSupersededEffFromMs = (activeSupersederId: string | undefined): number | null => {
        if (!activeSupersederId) return null;
        const effFrom = nextMeta
          ? nextMeta.effectiveFrom
          : (nextDec?.time.effectiveFrom && Number.isFinite(Date.parse(nextDec.time.effectiveFrom))
              ? Date.parse(nextDec.time.effectiveFrom)
              : null);
        if (effFrom !== null) return effFrom;
        return nextDec?.decidedAt && Number.isFinite(Date.parse(nextDec.decidedAt))
          ? Date.parse(nextDec.decidedAt)
          : null;
      };

      const renewalLeadDays = timeMeta?.renewalLeadDays ?? d.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;

      if (knownAtMs !== undefined) {
        const knownValidity = evaluateValidityAt({
          state: stateAtKnownAt,
          decidedAt: decidedAtAtKnownAt,
          effectiveFromMs: effFromMsResolved,
          effectiveUntilMs: effUntilMsResolved,
          supersededByDecisionId: supersededByDecisionId ?? null,
          supersededEffectiveFromMs: resolveSupersededEffFromMs(supersededByDecisionId),
          renewalLeadDays,
          atMs: knownAtMs,
        });
        inForceAtKnownAt = knownValidity.inForce;
      }

      // When `inForceAsOf` is explicitly provided without `knownAt`, evaluate against live supersession;
      // when `knownAt` is provided, strictly respect bitemporal visibility (`supersededByDecisionId`).
      const activeSupersederForQuery = supersededByDecisionId;
      const validityEval = evaluateValidityAt({
        state: stateAtKnownAt,
        decidedAt: decidedAtAtKnownAt,
        effectiveFromMs: effFromMsResolved,
        effectiveUntilMs: effUntilMsResolved,
        supersededByDecisionId: activeSupersederForQuery ?? null,
        supersededEffectiveFromMs: resolveSupersededEffFromMs(activeSupersederForQuery),
        renewalLeadDays,
        atMs: queryValidityMs,
      });
      const inForceAtQueryTime = validityEval.inForce;
      const effectiveFromIso = effFromMsResolved !== null ? new Date(effFromMsResolved).toISOString() : undefined;
      const effectiveUntilIso = effUntilMsResolved !== null ? new Date(effUntilMsResolved).toISOString() : undefined;

      const chosenOpt = d.chosenOptionId && stateAtKnownAt !== "ready"
        ? opts.find((o) => o.id === d.chosenOptionId)
        : undefined;

      const policyIdSet = new Set<string>();
      for (const p of d.policiesApplied) policyIdSet.add(p.policyId);
      for (const ex of d.exceptions) policyIdSet.add(ex.policyId);
      for (const c of conditions) if (c.policyId) policyIdSet.add(c.policyId);
      const policyIds = [...policyIdSet];

      const optionTexts = opts.map((o) => o.title);
      const versionTexts = versions.map((v) => v.summary);
      const condTexts = conditions.map((c) => c.conditionText);
      const searchableText = [
        d.question,
        d.typeId ?? "",
        rationaleAtKnownAt ?? "",
        ...optionTexts,
        ...versionTexts,
        ...condTexts,
        ...policyIds,
      ]
        .filter(Boolean)
        .join(" ");

      readableCandidates.push({
        decision: d,
        searchableText,
        ...(chosenOpt ? { chosenOptionTitle: chosenOpt.title } : {}),
        ...(rationaleAtKnownAt ? { rationale: rationaleAtKnownAt } : {}),
        conditions,
        policyIds,
        redactedMaterialCount,
        knownGaps,
        readableMaterialsCount: readableMaterials.length,
        outsideReferencesCount,
        entityHits,
        ...(inForceAtKnownAt !== undefined ? { inForceAtKnownAt } : {}),
        inForceAtQueryTime,
        ...(effectiveFromIso ? { effectiveFrom: effectiveFromIso } : {}),
        ...(effectiveUntilIso ? { effectiveUntil: effectiveUntilIso } : {}),
        ...(supersedesDecisionId ? { supersedesDecisionId } : {}),
        ...(supersededByDecisionId ? { supersededByDecisionId } : {}),
        ...(decidedAtAtKnownAt ? { decidedAtAtKnownAt } : {}),
        stateAtKnownAt,
      });
    }

    // Optional real embeddings in semantic mode when `knowledge.embedding` is configured and ready.
    let embeddingScores: number[] | undefined;
    if (rankingMode === "semantic" && queryText && readableCandidates.length > 0 && modelSvc) {
      try {
        const embAvail = await modelSvc.available("knowledge.embedding", context);
        if (embAvail.state === "ready") {
          const values = [queryText, ...readableCandidates.map((c) => c.searchableText.slice(0, 1000))];
          const embedded = await modelSvc.embed({ use: "knowledge.embedding", values }, context);
          if (embedded.embeddings.length === values.length) {
            const queryVec = embedded.embeddings[0]!;
            embeddingScores = readableCandidates.map((_, idx) => cosineSimilarity(queryVec, embedded.embeddings[idx + 1]!));
          }
        }
      } catch {
        // Gracefully fall back to lexical + semantic concept scoring if embeddings are unavailable.
        embeddingScores = undefined;
      }
    }

    const nowMs = now();
    const scored: DecisionPrecedentMatch[] = [];
    for (let idx = 0; idx < readableCandidates.length; idx++) {
      const cand = readableCandidates[idx]!;
      const d = cand.decision;
      const hayLower = cand.searchableText.toLowerCase();
      const hayTokens = normalizeTerms(cand.searchableText);
      const hayStems = new Set(hayTokens.map(conceptStem));

      let exactHits = 0;
      let stemHits = 0;
      for (const term of queryTerms) {
        if (hayLower.includes(term)) exactHits += 1;
      }
      for (const stem of queryStems) {
        if (hayStems.has(stem)) stemHits += 1;
      }

      const lexicalScore = queryTerms.length > 0 ? exactHits / queryTerms.length : 0.5;
      const stemScore = queryStems.size > 0 ? stemHits / queryStems.size : 0.5;
      const embScore = embeddingScores ? embeddingScores[idx]! : 0;

      // Require at least one signal match when a non-empty query was given and no type/entity filter matched.
      if (queryTerms.length > 0 && exactHits === 0 && stemHits === 0 && embScore < 0.25 && cand.entityHits === 0) {
        continue;
      }

      const typeBoost = input.typeId && d.typeId === input.typeId ? 0.15 : 0;
      const entityBoost = requestedEntities.size > 0 ? Math.min(0.25, (cand.entityHits / requestedEntities.size) * 0.25) : 0;
      const ageDays = Math.max(0, (nowMs - d.updatedAt) / (24 * 60 * 60 * 1000));
      const recencyBoost = Math.max(0, 0.1 * Math.exp(-ageDays / 180));

      let rawScore: number;
      if (rankingMode === "semantic") {
        const textScore = embeddingScores
          ? 0.55 * embScore + 0.3 * lexicalScore + 0.15 * stemScore
          : 0.65 * lexicalScore + 0.35 * stemScore;
        rawScore = textScore * 0.7 + typeBoost + entityBoost + recencyBoost;
      } else {
        rawScore = lexicalScore * 0.65 + typeBoost + entityBoost + recencyBoost;
      }

      const similarityScore = Math.max(0.01, Math.min(1, Number(rawScore.toFixed(3))));
      const isOneOff = d.scope === "this_case_only" || d.exceptions.some((ex) => ex.scope === "this_case_only");
      const isStandingPolicy = d.scope === "standing" && !isOneOff;
      const scopeLabel = scopeLabelFor(d.scope);
      const gradedOutcome = deriveGradedOutcome(d, cand.stateAtKnownAt, knownAtMs);

      const mergedGaps = [
        ...d.contextCompleteness.knownGaps.filter((g) => g.kind !== "unreadable_material"),
        ...cand.knownGaps,
      ];

      scored.push({
        decisionId: d.id,
        question: d.question,
        ...(d.typeId ? { typeId: d.typeId } : {}),
        state: cand.stateAtKnownAt,
        scope: d.scope,
        scopeLabel,
        isStandingPolicy,
        ...(isOneOff ? { cautionNote: ONE_OFF_CAUTION_NOTE } : {}),
        ...(cand.chosenOptionTitle ? { chosenOptionTitle: cand.chosenOptionTitle } : {}),
        ...(cand.rationale ? { rationale: cand.rationale } : {}),
        ...(cand.decidedAtAtKnownAt ? { decidedAt: cand.decidedAtAtKnownAt } : {}),
        ...(cand.effectiveFrom ? { effectiveFrom: cand.effectiveFrom } : {}),
        ...(cand.effectiveUntil ? { effectiveUntil: cand.effectiveUntil } : {}),
        ...(cand.supersedesDecisionId ? { supersedesDecisionId: cand.supersedesDecisionId } : {}),
        ...(cand.supersededByDecisionId ? { supersededByDecisionId: cand.supersededByDecisionId } : {}),
        ...(gradedOutcome ? { gradedOutcome } : {}),
        similarityScore,
        ...(input.knownAt ? { knownAt: input.knownAt } : {}),
        ...(cand.inForceAtKnownAt !== undefined ? { inForceAtKnownAt: cand.inForceAtKnownAt } : {}),
        inForceAtQueryTime: cand.inForceAtQueryTime,
        conditions: cand.conditions,
        ...(cand.policyIds.length ? { policyIds: cand.policyIds } : {}),
        rankingMode,
        ...(cand.redactedMaterialCount > 0 ? { redactedMaterialCount: cand.redactedMaterialCount } : {}),
        contextCompleteness: {
          ...d.contextCompleteness,
          workspaceItemsCount: cand.readableMaterialsCount,
          outsideReferencesCount: cand.outsideReferencesCount,
          knownGaps: mergedGaps,
        },
      });
    }

    scored.sort(
      (a, b) =>
        b.similarityScore - a.similarityScore ||
        (b.decidedAt ?? "").localeCompare(a.decidedAt ?? "") ||
        a.decisionId.localeCompare(b.decisionId),
    );

    return {
      precedents: scored.slice(0, limit),
      rankingMode,
      totalScanned: readableCandidates.length,
    };
  }

  async function countPolicyExceptions(
    context: ExecutionContext,
    input: ExceptionCountInput,
  ): Promise<ExceptionCountResult> {
    assertMemberAccess(context);
    const policyId = input.policyId.trim();
    if (!policyId) {
      throw new WorkspaceError("invalid_input", "policyId is required.");
    }
    const windowDays = Math.min(Math.max(input.windowDays ?? DEFAULT_EXCEPTION_WINDOW_DAYS, 1), 3650);
    const threshold = Math.min(Math.max(input.threshold ?? DEFAULT_EXCEPTION_THRESHOLD, 1), 1000);
    const sinceMs = now() - windowDays * 24 * 60 * 60 * 1000;

    const oneOffDecisionIds = new Set<string>();
    const standingDecisionIds = new Set<string>();

    // 1. Check structured conditions table keyed by policyId
    const condRows = await briefsRepository.listConditionsByPolicy(context.workspace, policyId, {
      sinceMs,
      includeSuperseded: false,
    });
    for (const row of condRows) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, row.decisionId);
      if (!dec || !(await canReadDecision(context, dec))) continue;
      if (row.scope === "this_case_only") oneOffDecisionIds.add(dec.id);
      else if (row.scope === "standing") standingDecisionIds.add(dec.id);
    }

    // 2. Also scan readable workspace decisions referencing `policyId` in `exceptions`, `policiesApplied`, or `fields.policyId`
    //    using cursor pagination so workspaces with > 500 decisions never truncate counts.
    let cursorUpdatedAt: number | undefined;
    let cursorId: string | undefined;
    for (let page = 0; page < 100; page++) {
      const batch = await projectRecordsRepository.listDecisions(context.workspace, {
        ...(cursorUpdatedAt !== undefined && cursorId !== undefined
          ? { beforeUpdatedAt: cursorUpdatedAt, beforeId: cursorId }
          : {}),
        limit: 200,
      });
      if (batch.length === 0) break;
      for (const dec of batch) {
        if (dec.createdAt < sinceMs) continue;
        if (!(await canReadDecision(context, dec))) continue;

        const matchingExceptions = dec.exceptions.filter((ex) => ex.policyId === policyId);
        for (const ex of matchingExceptions) {
          if (ex.scope === "this_case_only") oneOffDecisionIds.add(dec.id);
          else if (ex.scope === "standing") standingDecisionIds.add(dec.id);
        }

        const fieldPolicyId = typeof dec.fields?.policyId === "string" ? dec.fields.policyId : undefined;
        const appliesPolicy = fieldPolicyId === policyId || dec.policiesApplied.some((p) => p.policyId === policyId);
        if (appliesPolicy) {
          if (dec.scope === "this_case_only") oneOffDecisionIds.add(dec.id);
          else if (dec.scope === "standing" && dec.fields?.isPolicyException === true) standingDecisionIds.add(dec.id);
        }
      }
      if (batch.length < 200) break;
      const last = batch[batch.length - 1]!;
      cursorUpdatedAt = last.updatedAt;
      cursorId = last.id;
    }

    const oneOffCount = oneOffDecisionIds.size;
    const standingExceptionCount = standingDecisionIds.size;
    const reviewRecommended = oneOffCount >= threshold || standingExceptionCount > 0;
    const decisionIds = [...new Set([...oneOffDecisionIds, ...standingDecisionIds])].sort();

    return {
      policyId,
      oneOffCount,
      standingExceptionCount,
      windowDays,
      threshold,
      reviewRecommended,
      ...(reviewRecommended
        ? {
            proposalPrompt:
              standingExceptionCount > 0
                ? "Consider changing the policy — a standing policy departure was recorded."
                : `Consider changing the policy — ${oneOffCount} one-off exceptions recorded in the last ${windowDays} days (threshold: ${threshold}).`,
          }
        : {}),
      decisionIds,
    };
  }

  return {
    searchPrecedents,
    async searchPrecedentsForPort(context, input) {
      const res = await searchPrecedents(context, input);
      return res.precedents;
    },
    addCondition,
    listConditions,
    syncConditionsFromDecision,
    countPolicyExceptions,
  };
}
