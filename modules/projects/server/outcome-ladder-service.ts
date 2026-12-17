import { randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { OutcomeStepState } from "@open-workspace/core/project-records";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  defaultOutcomeLadderForType,
  isGradedOutcomeState,
  OUTCOMES_STAGES_EVENTS,
  type DecisionOutcomeLadderResult,
  type DecisionOutcomeStepRecord,
  type DecisionOutcomeStepView,
  type GradedOutcomeState,
  type OutcomeStepDefinition,
} from "@open-workspace/core/outcomes-stages";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionEvidencePort, DecisionRightsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { ProjectRecordsRepository, StoredDecision } from "./repository.ts";
import { DECISION_RESOURCE } from "./service.ts";
import type { OutcomeLadderRepository } from "./outcome-ladder-repository.ts";

/*
 * Z.17 E.6 Bitemporal Decision Outcome Ladder Service (BP77).
 *
 * Key invariants:
 * - Each decision type declares ordered outcome steps (default customer discount:
 *   approved -> quote_sent -> accepted_by_customer -> contract_signed -> paid; customizable).
 * - Append-only bitemporal history: withdrawals & updates NEVER overwrite prior recorded rows;
 *   only `supersededAt` is stamped atomically on the prior active row, so "what did we know on the day of
 *   signing?" (`knownAt`) still returns `"accepted"`, while the live view (`asOf: now, knownAt: now`)
 *   shows `"withdrawn"` and exposes the withdrawal for review (`DEC-AT-107`).
 * - Unconfirmed (`unknown`) steps are strictly excluded from completion rate and learning signals.
 * - Strict participant-only visibility (Z.1 / KNO-003): no blanket admin bypass, no stale `createdBy` bypass.
 * - Fail-closed `sourceAnchor` read validation on write and live masking on read.
 * - Optional `on-use` integration with `DECISION_EVIDENCE_PORT.recordOutcomeEvidence` (BP89).
 * - Works 100% with zero AI model configured (Part P.3).
 */

export interface RecordOutcomeStepInput {
  decisionId: string;
  stepKey: string;
  label?: string;
  stepOrder?: number;
  gradedOutcome?: GradedOutcomeState;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  validFrom?: number | string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface WithdrawOutcomeStepInput {
  decisionId: string;
  stepKey: string;
  validFrom?: number | string;
  reason?: string;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  metadata?: Record<string, unknown>;
}

export interface ListOutcomeLadderInput {
  decisionId: string;
  asOf?: number | string;
  knownAt?: number | string;
}

export interface OutcomeLadderServiceOptions {
  projectRecordsRepository: ProjectRecordsRepository;
  ladderRepository: OutcomeLadderRepository;
  events: Events;
  authorization?: Authorization;
  capabilities?: () => CapabilityRegistry | undefined;
  decisionRights?: () => DecisionRightsPort | undefined;
  evidencePort?: () => DecisionEvidencePort | undefined;
  now?: () => number;
}

function parseTimeMs(raw: number | string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return Math.max(0, Math.round(ms));
  }
  throw new WorkspaceError("invalid_input", `Invalid timestamp value: ${String(raw)}`);
}

function assertMemberAccess(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access decision outcome ladders.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access member decision outcome ladders.");
  }
}

/** Z.1 & KNO-003: Strict participant-only visibility; no blanket admin or stale `createdBy` bypass. */
function canReadDecision(context: ExecutionContext, decision: StoredDecision): boolean {
  if (decision.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
    || decision.informedIds.includes(uid)
  );
}

/** Z.1: Only owner, deciders, and consulted participants may advance or withdraw outcome ladder steps. */
function canEditDecision(context: ExecutionContext, decision: StoredDecision): boolean {
  if (decision.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
  );
}

function normalizeAnchorResourceType(type: string): string {
  return type === "file" ? "drive.file" : type;
}

function isAgentAct(context: ExecutionContext): boolean {
  if (context.actor.kind === "system") return false;
  if (context.delegation) return true;
  if (context.actor.kind === "agent") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp") return true;
  return false;
}

function actorKindOf(context: ExecutionContext): "person" | "agent" | "system" {
  if (context.actor.kind === "system") return "system";
  if (isAgentAct(context)) return "agent";
  return "person";
}

function provenanceGeneratedBy(context: ExecutionContext): {
  kind: "person_act" | "extraction_run" | "outside_agent";
  actorId: string;
  agentId?: string;
} {
  if (context.actor.kind === "system") {
    return { kind: "extraction_run", actorId: context.actor.id };
  }
  if (isAgentAct(context)) {
    const agentId = context.actor.agent?.id
      ?? (context.actor.kind === "agent" ? context.actor.id : context.delegation?.client);
    return {
      kind: "outside_agent",
      actorId: context.actor.id,
      ...(agentId ? { agentId } : {}),
    };
  }
  return { kind: "person_act", actorId: context.actor.id };
}

function resolveTemplateForDecision(decision: StoredDecision): OutcomeStepDefinition[] {
  const custom = decision.fields?.outcomeLadder;
  if (Array.isArray(custom) && custom.length > 0) {
    const parsed: OutcomeStepDefinition[] = [];
    for (let i = 0; i < custom.length; i += 1) {
      const item = custom[i] as Record<string, unknown> | null;
      if (!item || typeof item.key !== "string" || !item.key.trim()) continue;
      parsed.push({
        key: item.key.trim(),
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : item.key.trim(),
        order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : i + 1,
        ...(isGradedOutcomeState(item.expectedGrade) ? { expectedGrade: item.expectedGrade } : {}),
      });
    }
    if (parsed.length > 0) return parsed.sort((a, b) => a.order - b.order);
  }
  return [...defaultOutcomeLadderForType(decision.typeId)];
}

function toView(record: DecisionOutcomeStepRecord, includeSourceAnchor = true): DecisionOutcomeStepView {
  return {
    id: record.id,
    decisionId: record.decisionId,
    stepKey: record.stepKey,
    stepOrder: record.stepOrder,
    label: record.label,
    gradedOutcome: record.gradedOutcome,
    status: record.status,
    ...(includeSourceAnchor && record.sourceAnchor ? { sourceAnchor: record.sourceAnchor } : {}),
    ...(record.externalRecord ? { externalRecord: record.externalRecord } : {}),
    ...(record.evidenceId ? { evidenceId: record.evidenceId } : {}),
    validFrom: new Date(record.validFrom).toISOString(),
    ...(record.validTo !== undefined ? { validTo: new Date(record.validTo).toISOString() } : {}),
    recordedAt: new Date(record.recordedAt).toISOString(),
    ...(record.supersededAt !== undefined ? { supersededAt: new Date(record.supersededAt).toISOString() } : {}),
    actorId: record.actorId,
    actorKind: record.actorKind,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.metadata ? { metadata: record.metadata } : {}),
  };
}

function decisionFallbackAnchor(workspace: string, decision: StoredDecision): PinnedAnchor {
  return {
    resource: { workspace, type: DECISION_RESOURCE, id: decision.id },
    anchor: { kind: "decision", decisionId: decision.id, version: decision.version },
    revision: String(decision.version),
  };
}

export function createOutcomeLadderService(options: OutcomeLadderServiceOptions) {
  const { projectRecordsRepository, ladderRepository, events, authorization, capabilities, decisionRights, evidencePort } = options;
  const now = options.now ?? Date.now;

  /**
   * Fail-closed live read verification for `PinnedAnchor.resource` (mirrors `decisions/service.ts:532-605`).
   * Enforces workspace equality and live caller read permission before attaching or displaying an anchor.
   */
  async function canReadAnchorResource(
    context: ExecutionContext,
    anchor: PinnedAnchor,
  ): Promise<boolean> {
    const res = anchor?.resource;
    if (!res || !res.type?.trim() || !res.id?.trim()) return false;
    if (res.workspace !== context.workspace) return false;
    if (context.actor.kind === "system") return true;

    const normalizedType = normalizeAnchorResourceType(res.type.trim());
    const ref: ResourceRef = { workspace: context.workspace, type: normalizedType, id: res.id.trim() };

    if (normalizedType === "drive.file" || normalizedType === "drive.folder" || normalizedType === "drive.drive") {
      if (!authorization) return false;
      try {
        await authorization.check(context, ref, "read");
        return true;
      } catch {
        return false;
      }
    }

    if (normalizedType === DECISION_RESOURCE) {
      const target = await projectRecordsRepository.getDecision(context.workspace, ref.id);
      return Boolean(target && canReadDecision(context, target));
    }

    const registry = capabilities?.();
    if (!registry) return false;

    const verifyViaCapability = async (capId: string, args: Record<string, unknown>): Promise<boolean> => {
      try {
        await registry.execute(capId, args, context);
        return true;
      } catch {
        return false;
      }
    };

    switch (normalizedType) {
      case "approvals.request":
        return verifyViaCapability("approvals.request.get", { id: ref.id });
      case "minutes.summary":
        return verifyViaCapability("minutes.summary.get", { summary: ref.id });
      case "chat.conversation":
        return verifyViaCapability("chat.conversation.get", { conversation: ref.id });
      case "meet.meeting": {
        if (await verifyViaCapability("meet.meeting.get", { meeting: ref.id })) return true;
        return verifyViaCapability("rtc.call.get", { call: ref.id });
      }
      case "rtc.call":
        return verifyViaCapability("rtc.call.get", { call: ref.id });
      case "forms.form":
        return verifyViaCapability("forms.form.get", { id: ref.id });
      case "sites.site":
      case "sites.project":
        return verifyViaCapability("sites.project.get", { site: ref.id });
      case "calendar.event":
        return verifyViaCapability("calendar.event.get", { event: ref.id });
      case "todos.todo":
      case "todos.item":
        return verifyViaCapability("todos.item.get", { item: ref.id });
      default:
        // Fail closed for unrecognized or cross-boundary workspace resource references.
        return false;
    }
  }

  async function requireReadableAnchor(
    context: ExecutionContext,
    anchor: PinnedAnchor | undefined,
  ): Promise<void> {
    if (!anchor) return;
    if (anchor.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "sourceAnchor must belong to the active workspace.");
    }
    const readable = await canReadAnchorResource(context, anchor);
    if (!readable) {
      throw new WorkspaceError("forbidden", "You do not have read access to the referenced sourceAnchor resource.");
    }
  }

  async function resolveDynamicRights(
    context: ExecutionContext,
    decision: StoredDecision,
  ): Promise<{ canRead: boolean; canEdit: boolean }> {
    if (!decision.typeId) return { canRead: false, canEdit: false };
    const rights = decisionRights?.();
    if (!rights) return { canRead: false, canEdit: false };
    try {
      const rawAmount = decision.fields?.amount;
      const amount = typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount >= 0 ? rawAmount : undefined;
      const currency = typeof decision.fields?.currency === "string" && decision.fields.currency.trim() ? decision.fields.currency.trim() : undefined;
      const resolved = await rights.whoDecides(context, {
        decisionTypeId: decision.typeId,
        departmentId: decision.departmentId,
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        sensitivityLabelId: decision.sensitivityLabelId ?? undefined,
        reversibility: decision.reversibility,
        fields: decision.fields ?? undefined,
        requesterUserId: context.actor.id,
      });
      if (resolved.matchedRuleIds.length === 0) return { canRead: false, canEdit: false };
      const uid = context.actor.id;
      const isDecider = resolved.callerMayDecide || resolved.deciders.some((p) => p.userId === uid);
      const isDriver = resolved.drivers.some((p) => p.userId === uid);
      const isConsulted = resolved.consulted.some((p) => p.userId === uid);
      const isInformed = resolved.informed.some((p) => p.userId === uid);
      const canEdit = isDecider || isDriver || isConsulted;
      return { canRead: canEdit || isInformed, canEdit };
    } catch {
      return { canRead: false, canEdit: false };
    }
  }

  async function requireDecision(
    context: ExecutionContext,
    decisionId: string,
    mode: "read" | "edit",
  ): Promise<StoredDecision> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const id = decisionId?.trim();
    if (!id) throw new WorkspaceError("invalid_input", "decisionId is required.");
    const decision = await projectRecordsRepository.getDecision(context.workspace, id);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision ${id} was not found.`);
    }
    const staticRead = canReadDecision(context, decision);
    const staticEdit = canEditDecision(context, decision);
    const dynamic = !staticRead || (mode === "edit" && !staticEdit)
      ? await resolveDynamicRights(context, decision)
      : { canRead: false, canEdit: false };
    if (!staticRead && !dynamic.canRead) {
      throw new WorkspaceError("not_found", `Decision ${id} was not found.`);
    }
    if (mode === "edit" && !staticEdit && !dynamic.canEdit) {
      throw new WorkspaceError("forbidden", "You do not have permission to update outcome steps on this decision.");
    }
    return decision;
  }

  /**
   * Re-fetches and atomically updates the decision projection so concurrent edits to the decision
   * record are never clobbered by stale snapshots.
   */
  async function syncDecisionOutcomeProjection(
    workspace: string,
    decisionId: string,
    stepKey: string,
    label: string,
    status: "pending" | "in_progress" | "completed" | "failed" | "unknown",
    gradedOutcome: GradedOutcomeState,
    recordedAtMs: number,
    evidenceId?: string,
    externalRecord?: ExternalRecordReference,
    note?: string,
  ): Promise<void> {
    await projectRecordsRepository.atomically(async (store) => {
      const fresh = await store.getDecision(workspace, decisionId);
      if (!fresh) return;
      const nextState: OutcomeStepState = {
        stepKey,
        label,
        status,
        gradedOutcome,
        recordedAt: new Date(recordedAtMs).toISOString(),
        ...(evidenceId ? { evidenceId } : {}),
        ...(externalRecord ? { externalRecord } : {}),
        ...(note ? { note } : {}),
      };
      const nextSteps = [...fresh.outcomeSteps.filter((s) => s.stepKey !== stepKey), nextState];
      await store.putDecision({
        ...fresh,
        outcomeSteps: nextSteps,
        version: fresh.version + 1,
        updatedAt: Math.max(fresh.updatedAt, recordedAtMs),
      });
    });
  }

  async function maskStepView(
    context: ExecutionContext,
    record: DecisionOutcomeStepRecord,
    cache: Map<string, boolean>,
  ): Promise<DecisionOutcomeStepView> {
    if (!record.sourceAnchor) return toView(record, true);
    const cacheKey = `${record.sourceAnchor.resource.workspace}:${record.sourceAnchor.resource.type}:${record.sourceAnchor.resource.id}`;
    let allowed = cache.get(cacheKey);
    if (allowed === undefined) {
      allowed = await canReadAnchorResource(context, record.sourceAnchor);
      cache.set(cacheKey, allowed);
    }
    return toView(record, allowed);
  }

  async function listSteps(
    context: ExecutionContext,
    input: ListOutcomeLadderInput,
  ): Promise<DecisionOutcomeLadderResult> {
    const decision = await requireDecision(context, input.decisionId, "read");
    const currentMs = now();
    const hasKnownAt = input.knownAt !== undefined;
    const hasAsOf = input.asOf !== undefined;
    const knownAtMs = hasKnownAt ? parseTimeMs(input.knownAt, currentMs) : currentMs;
    // When asking "what did we know on day X?" (`knownAt` without explicit `asOf`), evaluate valid time as of `knownAt`.
    const asOfMs = hasAsOf ? parseTimeMs(input.asOf, currentMs) : (hasKnownAt ? knownAtMs : currentMs);

    const [activeAtPoint, historyAtKnown] = await Promise.all([
      ladderRepository.listOutcomeSteps(context.workspace, decision.id, { knownAtMs, asOfMs }),
      ladderRepository.listOutcomeSteps(context.workspace, decision.id, { knownAtMs }),
    ]);

    const template = resolveTemplateForDecision(decision);
    const activeByKey = new Map<string, DecisionOutcomeStepRecord>();
    for (const row of activeAtPoint) {
      const prev = activeByKey.get(row.stepKey);
      if (!prev || row.validFrom > prev.validFrom || (row.validFrom === prev.validFrom && row.recordedAt >= prev.recordedAt)) {
        activeByKey.set(row.stepKey, row);
      }
    }

    const anchorCache = new Map<string, boolean>();
    const templateKeys = new Set(template.map((t) => t.key));
    const orderedViews: DecisionOutcomeStepView[] = [];

    for (const def of template) {
      const matched = activeByKey.get(def.key);
      if (matched) {
        orderedViews.push(await maskStepView(context, matched, anchorCache));
      } else {
        orderedViews.push({
          decisionId: decision.id,
          stepKey: def.key,
          stepOrder: def.order,
          label: def.label,
          gradedOutcome: "unknown",
          status: "pending",
        });
      }
    }

    // Append any custom steps recorded beyond the declared template.
    const extraRows = [...activeByKey.keys()]
      .filter((k) => !templateKeys.has(k))
      .map((k) => activeByKey.get(k)!)
      .sort((a, b) => a.stepOrder - b.stepOrder || a.validFrom - b.validFrom);
    for (const row of extraRows) {
      orderedViews.push(await maskStepView(context, row, anchorCache));
    }

    const withdrawals: DecisionOutcomeStepView[] = [];
    const history: DecisionOutcomeStepView[] = [];
    for (const row of historyAtKnown) {
      const view = await maskStepView(context, row, anchorCache);
      history.push(view);
      if (row.status === "withdrawn") withdrawals.push(view);
    }

    let reachedCount = 0;
    let confirmedBusinessCount = 0;
    let withdrawnCount = 0;
    let pendingCount = 0;
    let unknownCount = 0;

    for (const step of orderedViews) {
      if (step.status === "reached") {
        if (step.gradedOutcome === "unknown") {
          unknownCount += 1;
        } else {
          reachedCount += 1;
          if (step.gradedOutcome === "completed_in_business_terms") {
            confirmedBusinessCount += 1;
          }
        }
      } else if (step.status === "withdrawn") {
        withdrawnCount += 1;
      } else if (step.status === "unknown") {
        unknownCount += 1;
      } else {
        pendingCount += 1;
      }
    }

    const totalSteps = orderedViews.length;
    const knownStepsCount = totalSteps - unknownCount;
    const completionRate = knownStepsCount > 0
      ? Number((reachedCount / knownStepsCount).toFixed(4))
      : null;

    return {
      decisionId: decision.id,
      asOf: new Date(asOfMs).toISOString(),
      knownAt: new Date(knownAtMs).toISOString(),
      steps: orderedViews,
      withdrawals,
      history,
      summary: {
        totalSteps,
        reachedCount,
        confirmedBusinessCount,
        withdrawnCount,
        pendingCount,
        unknownCount,
        knownStepsCount,
        completionRate,
        excludedFromLearningCount: unknownCount + withdrawnCount,
      },
    };
  }

  async function recordStep(
    context: ExecutionContext,
    input: RecordOutcomeStepInput,
  ): Promise<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }> {
    const decision = await requireDecision(context, input.decisionId, "edit");
    const stepKey = input.stepKey?.trim();
    if (!stepKey) throw new WorkspaceError("invalid_input", "stepKey is required.");

    await requireReadableAnchor(context, input.sourceAnchor);

    const template = resolveTemplateForDecision(decision);
    const matchedDef = template.find((t) => t.key === stepKey);
    const stepOrder = input.stepOrder ?? matchedDef?.order ?? (template.length + 1);
    const label = input.label?.trim() || matchedDef?.label || stepKey;
    const gradedOutcome: GradedOutcomeState = input.gradedOutcome ?? matchedDef?.expectedGrade ?? "accepted";
    if (!isGradedOutcomeState(gradedOutcome)) {
      throw new WorkspaceError("invalid_input", `Invalid gradedOutcome: ${String(gradedOutcome)}`);
    }

    const status = gradedOutcome === "unknown" ? "unknown" : "reached";
    const preliminaryValidFrom = input.validFrom !== undefined ? parseTimeMs(input.validFrom, now()) : undefined;

    // Optional integration with DECISION_EVIDENCE_PORT (on-use, Z.17 E.6 / BP89).
    // Propagate WorkspaceError (forbidden, invalid_input, not_found, conflict) instead of swallowing!
    let evidenceId: string | undefined;
    const evidence = evidencePort?.();
    if (evidence) {
      const anchor = input.sourceAnchor ?? decisionFallbackAnchor(context.workspace, decision);
      const evidenceTs = now();
      try {
        const createdEvidence = await evidence.recordOutcomeEvidence(context, {
          decisionId: decision.id,
          stepKey,
          gradedOutcome,
          anchor,
          provenance: {
            wasAttributedTo: context.actor.id,
            wasGeneratedBy: provenanceGeneratedBy(context),
            wasDerivedFrom: [],
            generatedAtTime: new Date(evidenceTs).toISOString(),
            assertion: "stated",
          },
          validFrom: new Date(preliminaryValidFrom ?? evidenceTs).toISOString(),
          summary: input.reason?.trim() || label,
          ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        });
        evidenceId = createdEvidence.id;
      } catch (err) {
        if (isWorkspaceError(err)) throw err;
        throw new WorkspaceError("unavailable", "Failed to record decision outcome evidence.");
      }
    }

    // All active-row selection, monotonic recordedAt computation, superseding CAS check, and inserts
    // execute atomically inside the transaction to prevent TOCTOU races!
    const committedRow = await ladderRepository.atomically(async (store) => {
      const existingAll = await store.listOutcomeSteps(context.workspace, decision.id, {
        stepKey,
        includeSuperseded: true,
      });
      const maxRecorded = existingAll.reduce((max, r) => Math.max(max, r.recordedAt), 0);
      const recordedAt = Math.max(now(), maxRecorded + 1);
      const validFrom = preliminaryValidFrom ?? recordedAt;

      const newRow: DecisionOutcomeStepRecord = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: decision.id,
        stepKey,
        stepOrder,
        label,
        gradedOutcome,
        status,
        ...(input.sourceAnchor ? { sourceAnchor: input.sourceAnchor } : {}),
        ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
        ...(evidenceId ? { evidenceId } : {}),
        validFrom,
        recordedAt,
        actorId: context.actor.id,
        actorKind: actorKindOf(context),
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };

      const openPrior = existingAll.filter((r) => r.supersededAt === undefined && r.validTo === undefined);
      for (const prev of openPrior) {
        // Bitemporal append-only: NEVER overwrite prev's validFrom/validTo/status; stamp supersededAt only.
        const superseded = await store.supersedeOutcomeStep(context.workspace, prev.id, recordedAt);
        if (!superseded) {
          throw new WorkspaceError("conflict", `Outcome step "${stepKey}" changed concurrently; please retry.`);
        }
        if (validFrom > prev.validFrom) {
          await store.putOutcomeStep({
            ...prev,
            id: randomUUID(),
            validTo: validFrom,
            recordedAt,
            supersededAt: undefined,
            metadata: {
              ...(prev.metadata ?? {}),
              closedByStepId: newRow.id,
              priorStepId: prev.id,
            },
          });
        }
      }
      await store.putOutcomeStep(newRow);
      return newRow;
    });

    await syncDecisionOutcomeProjection(
      context.workspace,
      decision.id,
      stepKey,
      label,
      status === "unknown" ? "unknown" : "completed",
      gradedOutcome,
      committedRow.recordedAt,
      evidenceId,
      input.externalRecord,
      input.reason?.trim(),
    );

    await events.publish(context, OUTCOMES_STAGES_EVENTS.outcomeStepRecorded, {
      decisionId: decision.id,
      stepId: committedRow.id,
      stepKey,
      stepOrder,
      label,
      gradedOutcome,
      status,
      validFrom: new Date(committedRow.validFrom).toISOString(),
      recordedAt: new Date(committedRow.recordedAt).toISOString(),
      ...(evidenceId ? { evidenceId } : {}),
    }, { subject: decision.id });

    const ladder = await listSteps(context, { decisionId: decision.id });
    return { step: toView(committedRow, true), ladder };
  }

  async function withdrawStep(
    context: ExecutionContext,
    input: WithdrawOutcomeStepInput,
  ): Promise<{ withdrawal: DecisionOutcomeStepView; endedValidTo: string; ladder: DecisionOutcomeLadderResult }> {
    const decision = await requireDecision(context, input.decisionId, "edit");
    const stepKey = input.stepKey?.trim();
    if (!stepKey) throw new WorkspaceError("invalid_input", "stepKey is required.");

    await requireReadableAnchor(context, input.sourceAnchor);

    // Pre-check current step state before emitting external evidence so invalid/double withdrawals fail fast.
    const preRows = await ladderRepository.listOutcomeSteps(context.workspace, decision.id, {
      stepKey,
      includeSuperseded: true,
    });
    const preActive = preRows.filter((r) => r.supersededAt === undefined && r.validTo === undefined);
    const preLatest = preActive[preActive.length - 1];
    if (!preLatest) {
      throw new WorkspaceError("not_found", `No active outcome step "${stepKey}" exists on decision ${decision.id} to withdraw.`);
    }
    if (preLatest.status === "withdrawn") {
      throw new WorkspaceError("conflict", `Outcome step "${stepKey}" on decision ${decision.id} is already withdrawn.`);
    }

    const reason = input.reason?.trim() || "Outcome step withdrawn";
    const preliminaryWithdrawValidAt = input.validFrom !== undefined ? parseTimeMs(input.validFrom, now()) : undefined;
    const inheritedAnchor = !input.sourceAnchor && preLatest.sourceAnchor
      && (await canReadAnchorResource(context, preLatest.sourceAnchor))
      ? preLatest.sourceAnchor
      : undefined;

    let evidenceId: string | undefined;
    const evidence = evidencePort?.();
    if (evidence) {
      const anchor = input.sourceAnchor ?? inheritedAnchor ?? decisionFallbackAnchor(context.workspace, decision);
      const evidenceTs = now();
      try {
        // Open reversal evidence starting at withdrawValidAt — omit validTo (never zero-width validFrom === validTo).
        const createdEvidence = await evidence.recordOutcomeEvidence(context, {
          decisionId: decision.id,
          stepKey,
          gradedOutcome: "unknown",
          anchor,
          provenance: {
            wasAttributedTo: context.actor.id,
            wasGeneratedBy: provenanceGeneratedBy(context),
            wasDerivedFrom: preLatest.evidenceId ? [preLatest.evidenceId] : [],
            generatedAtTime: new Date(evidenceTs).toISOString(),
            assertion: "stated",
          },
          validFrom: new Date(preliminaryWithdrawValidAt ?? evidenceTs).toISOString(),
          summary: reason,
          ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
          metadata: {
            ...(input.metadata ?? {}),
            withdrawal: true,
            priorStepId: preLatest.id,
            priorGradedOutcome: preLatest.gradedOutcome,
          },
        });
        evidenceId = createdEvidence.id;
      } catch (err) {
        if (isWorkspaceError(err)) throw err;
        throw new WorkspaceError("unavailable", "Failed to record decision outcome withdrawal evidence.");
      }
    }

    // Re-read active step, reject already-withdrawn, compute monotonic recordedAt, check CAS boolean, and append inside atomically!
    const { withdrawalRow, prevRow, withdrawValidAt } = await ladderRepository.atomically(async (store) => {
      const existingAll = await store.listOutcomeSteps(context.workspace, decision.id, {
        stepKey,
        includeSuperseded: true,
      });
      const activeRows = existingAll.filter((r) => r.supersededAt === undefined && r.validTo === undefined);
      const prev = activeRows[activeRows.length - 1];
      if (!prev) {
        throw new WorkspaceError("not_found", `No active outcome step "${stepKey}" exists on decision ${decision.id} to withdraw.`);
      }
      if (prev.status === "withdrawn") {
        throw new WorkspaceError("conflict", `Outcome step "${stepKey}" on decision ${decision.id} is already withdrawn.`);
      }

      const maxRecorded = existingAll.reduce((max, r) => Math.max(max, r.recordedAt), 0);
      const recordedAt = Math.max(now(), maxRecorded + 1);
      const validAt = preliminaryWithdrawValidAt ?? recordedAt;

      const wRow: DecisionOutcomeStepRecord = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: decision.id,
        stepKey: prev.stepKey,
        stepOrder: prev.stepOrder,
        label: prev.label,
        gradedOutcome: "unknown",
        status: "withdrawn",
        ...(input.sourceAnchor ? { sourceAnchor: input.sourceAnchor } : inheritedAnchor ? { sourceAnchor: inheritedAnchor } : {}),
        ...(input.externalRecord ? { externalRecord: input.externalRecord } : prev.externalRecord ? { externalRecord: prev.externalRecord } : {}),
        ...(evidenceId ? { evidenceId } : {}),
        validFrom: validAt,
        recordedAt,
        actorId: context.actor.id,
        actorKind: actorKindOf(context),
        reason,
        metadata: {
          ...(input.metadata ?? {}),
          withdrawal: true,
          priorStepId: prev.id,
          priorGradedOutcome: prev.gradedOutcome,
          priorValidFrom: new Date(prev.validFrom).toISOString(),
          endedValidityAt: new Date(validAt).toISOString(),
        },
      };

      // 1. Mark prior active row superseded ONLY at `recordedAt`, leaving its original valid interval intact for `knownAt < recordedAt`.
      const superseded = await store.supersedeOutcomeStep(context.workspace, prev.id, recordedAt);
      if (!superseded) {
        throw new WorkspaceError("conflict", `Outcome step "${stepKey}" changed concurrently during withdrawal; please retry.`);
      }
      // 2. If withdrawal takes effect after `prev.validFrom`, append a closed-validity historical span `[prev.validFrom, validAt)` recorded at `recordedAt`.
      if (validAt > prev.validFrom) {
        await store.putOutcomeStep({
          ...prev,
          id: randomUUID(),
          validTo: validAt,
          recordedAt,
          supersededAt: undefined,
          metadata: {
            ...(prev.metadata ?? {}),
            closedByWithdrawalId: wRow.id,
            priorStepId: prev.id,
          },
        });
      }
      // 3. Append the active reversal record starting at `validAt`.
      await store.putOutcomeStep(wRow);
      return { withdrawalRow: wRow, prevRow: prev, withdrawValidAt: validAt };
    });

    await syncDecisionOutcomeProjection(
      context.workspace,
      decision.id,
      prevRow.stepKey,
      prevRow.label,
      "unknown",
      "unknown",
      withdrawalRow.recordedAt,
      evidenceId,
      input.externalRecord ?? prevRow.externalRecord,
      `Withdrawn: ${reason}`,
    );

    const endedValidTo = new Date(withdrawValidAt).toISOString();
    await events.publish(context, OUTCOMES_STAGES_EVENTS.outcomeStepWithdrawn, {
      decisionId: decision.id,
      withdrawalId: withdrawalRow.id,
      priorStepId: prevRow.id,
      stepKey: prevRow.stepKey,
      label: prevRow.label,
      endedValidTo,
      recordedAt: new Date(withdrawalRow.recordedAt).toISOString(),
      reason,
      ...(evidenceId ? { evidenceId } : {}),
    }, { subject: decision.id });

    const ladder = await listSteps(context, { decisionId: decision.id });
    const maskedWithdrawal = await maskStepView(context, withdrawalRow, new Map());
    return {
      withdrawal: maskedWithdrawal,
      endedValidTo,
      ladder,
    };
  }

  return {
    recordStep,
    withdrawStep,
    listSteps,
  };
}

export type OutcomeLadderService = ReturnType<typeof createOutcomeLadderService>;
