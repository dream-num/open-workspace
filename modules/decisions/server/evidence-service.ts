import { randomUUID } from "node:crypto";
import { anchorQuoteOf, isPinnedAnchor, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  classifyRecommendationAdoption,
  DECISION_EVENTS,
  type DecisionScope,
  type EvidenceAssertion,
  type EvidenceExplanation,
  type EvidenceItem,
  type EvidenceKind,
  type EvidenceProvenance,
  type GradedOutcomeState,
  type OutcomeStepState,
  type ProvenanceActivity,
  type StanceKind,
} from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  isTextBearingAnchorKind,
  normalizeAnchorQuote,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type {
  AddDecisionEvidenceInput,
  DecisionEvidenceListFilter,
  DecisionEvidencePort,
  SetDecisionStanceInput,
} from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import {
  materializeEvidenceItem,
  type DecisionEvidenceRepository,
  type StoredDecisionEvidence,
  type StoredRecommendationLabel,
} from "./evidence-repository.ts";
import type { DecisionsRepository, StoredDecision } from "./repository.ts";

/*
 * Decision Evidence Service (BP89; Z.17 E.1–E.4, E.11, E.14, E.16):
 *   - Append-only bitemporal `EvidenceItem` store (validFrom/validTo + recordedAt/supersededAt).
 *   - Anti-spoofing assertion enforcement (E.3): `stated` only for verbatim authored / structured acts;
 *     model/extraction/outside-agent inferences are ALWAYS forced to `inferred` with basis & confidence;
 *     ONLY the author whose position it represents may confirm, correct, or reject an inferred position.
 *   - Cycle-safe W3C PROV-O `wasDerivedFrom` lineage traversal, root-origin resolution, `"same source"`
 *     restatement grouping, and deduplicated independent confirmation counting (E.4, E.11).
 *   - Strict fail-closed live source-rights re-checking & redaction stubs (E.14, DEC-AT-108):
 *     zero quote/summary/conditions/attribution leakage when caller lacks read access to cited source;
 *     zero cross-decision lookup of any other person's positions.
 *   - Implements `DECISION_EVIDENCE_PORT` for sibling tracks (BP77, BP90, BP92, BP54).
 */

export const DECISION_RESOURCE_TYPE = "decisions.decision";

export interface DecisionEvidenceServiceOptions {
  evidenceRepository: DecisionEvidenceRepository;
  decisionsRepository: DecisionsRepository;
  events: Events;
  authorization?: Authorization;
  capabilities?: () => CapabilityRegistry | undefined;
  now?: () => number;
}

export interface EvidenceListEntry {
  item: EvidenceItem;
  rootOriginId: string;
  sameSourceGroupId: string;
  isRestatement: boolean;
  restatementCount: number;
  appearancesCount: number;
  redacted: boolean;
  redactedReason?: string;
}

export interface EvidenceOriginGroup {
  rootOriginId: string;
  sameSourceGroupId: string;
  sameSource: boolean;
  appearancesCount: number;
  restatementCount: number;
  countsAsIndependent: boolean;
  primaryItem: EvidenceItem;
  restatements: EvidenceItem[];
  redacted: boolean;
}

export interface EvidenceListSummary {
  totalAppearances: number;
  independentCount: number;
  independentConfirmations: number;
  statedCount: number;
  confirmedCount: number;
  inferredCount: number;
  rejectedCount: number;
  redactedCount: number;
}

export interface EvidenceListResult {
  decisionId: string;
  items: EvidenceItem[];
  entries: EvidenceListEntry[];
  groups: EvidenceOriginGroup[];
  summary: EvidenceListSummary;
  recommendationLabels: StoredRecommendationLabel[];
}

export interface MyInferredEvidenceEntry {
  decisionId: string;
  decisionQuestion: string;
  decisionState: StoredDecision["state"];
  item: EvidenceItem;
  redacted: boolean;
}

export interface AddEvidenceCommandInput {
  decisionId: string;
  kind: EvidenceKind;
  stance?: StanceKind;
  optionId?: string;
  optionVersion?: number;
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  authorId?: string;
  authorKind?: "person" | "agent";
  validFrom?: string;
  validTo?: string;
  assertion?: EvidenceAssertion;
  conditions?: string[];
  scope?: DecisionScope;
  outcomeStepKey?: string;
  gradedOutcome?: GradedOutcomeState;
  provenance?: Partial<EvidenceProvenance> & { wasGeneratedBy?: Partial<ProvenanceActivity> };
  derivedFrom?: string[];
  confidence?: number;
  summary?: string;
  basis?: string[];
  metadata?: Record<string, unknown>;
}

export interface UpdateEvidenceCommandInput {
  evidenceId: string;
  stance?: StanceKind;
  optionId?: string;
  optionVersion?: number;
  anchor?: PinnedAnchor;
  quote?: PassageAnchorQuote;
  validFrom?: string;
  validTo?: string | null;
  conditions?: string[];
  scope?: DecisionScope;
  outcomeStepKey?: string;
  gradedOutcome?: GradedOutcomeState;
  derivedFrom?: string[];
  confidence?: number;
  summary?: string;
  basis?: string[];
  metadata?: Record<string, unknown>;
}

export interface ConfirmEvidenceCommandInput {
  evidenceId: string;
  decision: "confirmed" | "rejected";
  note?: string;
}

export interface WithdrawEvidenceCommandInput {
  evidenceId: string;
  reason?: string;
  effectiveAt?: string;
}

export interface ListEvidenceQueryInput extends DecisionEvidenceListFilter {
  decisionId: string;
}

const PRE_DECISION_STATES = new Set(["open", "preparing", "ready"]);

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function parseTimestampMs(raw: string | undefined, fieldName: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new WorkspaceError("invalid_input", `${fieldName} must be a valid ISO-8601 timestamp.`);
  }
  return parsed;
}

function isOutsideAgentContext(context: ExecutionContext): boolean {
  if (context.delegation) return true;
  if (context.actor.kind === "agent") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp" && context.actor.kind !== "system") return true;
  return false;
}

function isParticipant(userId: string, d: StoredDecision): boolean {
  return (
    d.ownerId === userId
    || d.deciderIds.includes(userId)
    || d.consultedIds.includes(userId)
    || d.informedIds.includes(userId)
  );
}

function canReadDecision(context: ExecutionContext, d: StoredDecision): boolean {
  if (d.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  return isParticipant(context.actor.id, d);
}

function canEditDecision(context: ExecutionContext, d: StoredDecision): boolean {
  if (d.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  const uid = context.actor.id;
  return d.ownerId === uid || d.deciderIds.includes(uid) || d.consultedIds.includes(uid);
}

function canManageGovernance(context: ExecutionContext, d: StoredDecision): boolean {
  if (d.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  const uid = context.actor.id;
  return d.ownerId === uid || d.deciderIds.includes(uid);
}

function sourceAnchorLabel(anchor: PassageAnchor): string {
  switch (anchor.kind) {
    case "comment": return "comment";
    case "cell":
    case "range":
    case "chart": return "spreadsheet cell";
    case "paragraph":
    case "page":
    case "file": return "document";
    case "slide": return "slide";
    case "baseRecord": return "record";
    case "boardElement": return "board item";
    case "message": return "message";
    case "mailPart": return "email";
    case "minutes": return "meeting minutes";
    case "transcriptSegment": return "transcript segment";
    case "calendarEvent": return "calendar event";
    case "task": return "task";
    case "outsideRecord": return "outside record";
    case "decision": return "decision";
    case "source": return "source";
  }
}

/**
 * Strips all sensitive identifiers, quotes, and revisions from a `PinnedAnchor` while preserving
 * `resource.type` and `anchor.kind` so a redacted stub satisfies `pinnedAnchorSchema` without leaking
 * any source title, ID, location, or text (E.14, DEC-AT-108).
 */
export function redactPinnedAnchor(pinned: PinnedAnchor, workspaceId: string): PinnedAnchor {
  const resource: ResourceRef = {
    workspace: workspaceId,
    type: pinned.resource.type,
    id: "restricted",
  };
  const a = pinned.anchor;
  let anchor: PassageAnchor;
  switch (a.kind) {
    case "file":
      anchor = { kind: "file" };
      break;
    case "paragraph":
      anchor = { kind: "paragraph", start: 0 };
      break;
    case "cell":
      anchor = { kind: "cell", sheetId: "restricted", row: 0, column: 0 };
      break;
    case "range":
      anchor = { kind: "range", sheetId: "restricted", startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 };
      break;
    case "chart":
      anchor = { kind: "chart", sheetId: "restricted", chartId: "restricted" };
      break;
    case "comment":
      anchor = { kind: "comment", subUnitId: "restricted", threadId: "restricted", commentId: "restricted" };
      break;
    case "baseRecord":
      anchor = { kind: "baseRecord", tableId: "restricted", recordId: "restricted" };
      break;
    case "boardElement":
      anchor = { kind: "boardElement", elementId: "restricted" };
      break;
    case "page":
      anchor = { kind: "page", page: 1 };
      break;
    case "source":
      anchor = { kind: "source", href: "#/restricted" };
      break;
    case "slide":
      anchor = { kind: "slide", slideId: "restricted" };
      break;
    case "message":
      anchor = { kind: "message", conversation: "restricted" };
      break;
    case "minutes":
      anchor = { kind: "minutes", item: 0, revision: 0, segmentId: "restricted", startMs: 0, endMs: 0, href: "#/meet/minutes/restricted" };
      break;
    case "mailPart":
      anchor = { kind: "mailPart", mailboxId: "restricted", messageId: "restricted", mimePart: "restricted", startOffset: 0 };
      break;
    case "transcriptSegment":
      anchor = { kind: "transcriptSegment", callId: "restricted", transcriptRevision: "restricted", segmentId: "restricted", startMs: 0, endMs: 0 };
      break;
    case "calendarEvent":
      anchor = { kind: "calendarEvent", calendarId: "restricted", eventId: "restricted" };
      break;
    case "task":
      anchor = { kind: "task", listId: "restricted", taskId: "restricted" };
      break;
    case "outsideRecord":
      anchor = { kind: "outsideRecord", connectionId: "restricted", recordId: "restricted" };
      break;
    case "decision":
      anchor = { kind: "decision", decisionId: "restricted" };
      break;
  }
  return { resource, anchor };
}

/**
 * Produces a zero-leak redacted `EvidenceItem` stub for a viewer who may read the decision
 * but does NOT have read permission on the cited source (E.14, DEC-AT-108).
 */
export function redactEvidenceItem(item: EvidenceItem): { item: EvidenceItem; reason: string } {
  const kindLabel = sourceAnchorLabel(item.anchor.anchor);
  const message = `A cited ${kindLabel} is restricted under your current access permissions.`;
  const redacted: EvidenceItem = {
    id: item.id,
    workspaceId: item.workspaceId,
    decisionId: item.decisionId,
    kind: item.kind,
    ...(item.optionId ? { optionId: item.optionId } : {}),
    ...(item.optionVersion !== undefined ? { optionVersion: item.optionVersion } : {}),
    anchor: redactPinnedAnchor(item.anchor, item.workspaceId),
    authorId: "restricted",
    authorKind: item.authorKind,
    validFrom: item.validFrom,
    ...(item.validTo ? { validTo: item.validTo } : {}),
    recordedAt: item.recordedAt,
    ...(item.supersededAt ? { supersededAt: item.supersededAt } : {}),
    assertion: item.assertion,
    ...(item.scope ? { scope: item.scope } : {}),
    ...(item.outcomeStepKey ? { outcomeStepKey: item.outcomeStepKey } : {}),
    ...(item.gradedOutcome ? { gradedOutcome: item.gradedOutcome } : {}),
    provenance: {
      wasAttributedTo: "restricted",
      wasGeneratedBy: { kind: item.provenance.wasGeneratedBy.kind },
      wasDerivedFrom: item.provenance.wasDerivedFrom,
      generatedAtTime: item.provenance.generatedAtTime,
      assertion: item.provenance.assertion,
      ...(item.provenance.confidence !== undefined ? { confidence: item.provenance.confidence } : {}),
    },
    summary: message,
    metadata: {
      redacted: true,
      sourceAnchorKind: item.anchor.anchor.kind,
      sourceResourceType: item.anchor.resource.type,
      message,
    },
  };
  return { item: redacted, reason: message };
}

/**
 * Cycle-safe resolution of root origin IDs and ordered ancestor lineage chain from root to `targetId`
 * across all rows of a decision (E.4, E.11).
 */
export function computeLineage(
  targetId: string,
  byId: ReadonlyMap<string, StoredDecisionEvidence>,
): { rootOriginId: string; allRootIds: string[]; chainIds: string[] } {
  const roots = new Set<string>();
  const chainOrder: string[] = [];
  const emittedInChain = new Set<string>();

  function dfs(currentId: string, path: Set<string>): void {
    const node = byId.get(currentId);
    if (!node) {
      roots.add(currentId);
      return;
    }
    const parents = node.provenance.wasDerivedFrom.filter((pid) => pid && pid !== currentId);
    if (parents.length === 0) {
      roots.add(currentId);
      if (!emittedInChain.has(currentId)) {
        emittedInChain.add(currentId);
        chainOrder.push(currentId);
      }
      return;
    }

    const nextPath = new Set(path);
    nextPath.add(currentId);
    let traversedAny = false;
    for (const parentId of parents) {
      if (nextPath.has(parentId)) {
        // Cycle detected: break deterministically using the lexicographically smallest ID in the cycle.
        const cycleMembers = [...nextPath];
        cycleMembers.sort((a, b) => a.localeCompare(b));
        roots.add(cycleMembers[0]);
        continue;
      }
      traversedAny = true;
      dfs(parentId, nextPath);
    }
    if (!traversedAny && roots.size === 0) {
      roots.add(currentId);
    }
    if (!emittedInChain.has(currentId)) {
      emittedInChain.add(currentId);
      chainOrder.push(currentId);
    }
  }

  dfs(targetId, new Set());
  const allRootIds = [...roots].sort((a, b) => a.localeCompare(b));
  const rootOriginId = allRootIds[0] ?? targetId;
  return { rootOriginId, allRootIds, chainIds: chainOrder };
}

function isWithdrawnRow(row: StoredDecisionEvidence, referenceMs: number, historicalQuery = false): boolean {
  if (row.assertion === "rejected") return false;
  if (row.validTo !== null && row.validTo <= referenceMs) return true;
  if (!historicalQuery && row.metadata?.withdrawn === true) return true;
  return false;
}

function countsAsActiveIndependentSupport(
  row: StoredDecisionEvidence,
  referenceMs: number,
  historicalQuery = false,
): boolean {
  if (!historicalQuery && row.supersededAt !== null) return false;
  if (row.assertion !== "stated" && row.assertion !== "confirmed") return false;
  if (isWithdrawnRow(row, referenceMs, historicalQuery)) return false;
  return true;
}

function normalizeResourceType(type: string): string {
  return type === "file" ? "drive.file" : type;
}

export function createDecisionEvidenceService(options: DecisionEvidenceServiceOptions) {
  const { evidenceRepository, decisionsRepository, events, authorization } = options;
  const now = options.now ?? Date.now;

  function assertMemberAccess(context: ExecutionContext) {
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace decision evidence.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision evidence workflows.");
    }
  }

  async function requireReadableDecision(context: ExecutionContext, decisionId: string): Promise<StoredDecision> {
    const stored = await decisionsRepository.getDecision(context.workspace, decisionId);
    if (!stored || !canReadDecision(context, stored)) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(
        context,
        { workspace: context.workspace, type: DECISION_RESOURCE_TYPE, id: stored.id },
        "read",
      );
    }
    return stored;
  }

  async function requireEditableDecision(context: ExecutionContext, decisionId: string): Promise<StoredDecision> {
    const stored = await requireReadableDecision(context, decisionId);
    if (!canEditDecision(context, stored)) {
      throw new WorkspaceError("forbidden", "You do not have permission to add or modify evidence on this decision.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(
        context,
        { workspace: context.workspace, type: DECISION_RESOURCE_TYPE, id: stored.id },
        "edit",
      );
    }
    return stored;
  }

  /**
   * Live fail-closed read-permission verification on any cited `PinnedAnchor` source (E.14, DEC-AT-108).
   */
  async function canReadSourceAnchor(context: ExecutionContext, pinned: PinnedAnchor): Promise<boolean> {
    if (pinned.resource.workspace !== context.workspace) return false;
    if (context.actor.kind === "system") return true;

    const normalizedType = normalizeResourceType(pinned.resource.type);
    const resourceId = pinned.resource.id;
    const ref: ResourceRef = { workspace: context.workspace, type: normalizedType, id: resourceId };

    // External record references carry no local workspace file ACL yet (BP78); governed by decision visibility.
    if (pinned.anchor.kind === "outsideRecord" || pinned.resource.source !== undefined || normalizedType === "outside.record") {
      return true;
    }

    if (normalizedType === "drive.file" || normalizedType === "drive.folder" || normalizedType === "drive.drive") {
      if (!authorization) return false;
      try {
        await authorization.check(context, ref, "read");
        return true;
      } catch (error) {
        if (isWorkspaceError(error) && (error.code === "not_found" || error.code === "forbidden" || error.code === "unauthenticated")) {
          return false;
        }
        return false;
      }
    }

    if (normalizedType === DECISION_RESOURCE_TYPE) {
      const targetId = pinned.anchor.kind === "decision" ? pinned.anchor.decisionId : resourceId;
      const target = await decisionsRepository.getDecision(context.workspace, targetId);
      return Boolean(target && canReadDecision(context, target));
    }

    const registry = options.capabilities?.();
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
        return verifyViaCapability("approvals.request.get", { id: resourceId });
      case "minutes.summary":
        return verifyViaCapability("minutes.summary.get", { summary: resourceId });
      case "chat.conversation":
        return verifyViaCapability("chat.conversation.get", { conversation: resourceId });
      case "chat.message": {
        const conversation = pinned.anchor.kind === "message" ? pinned.anchor.conversation : undefined;
        if (!conversation) return false;
        if (await verifyViaCapability("chat.message.get", { conversation, message: resourceId })) return true;
        return verifyViaCapability("chat.conversation.get", { conversation });
      }
      case "mail.message": {
        let mailbox: string | undefined;
        let message: string | undefined;
        if (pinned.anchor.kind === "mailPart") {
          mailbox = pinned.anchor.mailboxId;
          message = pinned.anchor.messageId;
        } else {
          try {
            const parsed = JSON.parse(resourceId) as unknown;
            if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
              [mailbox, message] = parsed;
            }
          } catch {
            // Unparseable mail message ID -> fail closed.
          }
        }
        if (!mailbox || !message) return false;
        return verifyViaCapability("mail.thread.get", { mailbox, message });
      }
      case "transcription.transcript":
        return verifyViaCapability("transcription.transcript.get", { transcript: resourceId });
      case "meet.meeting": {
        if (await verifyViaCapability("meet.meeting.get", { meeting: resourceId })) return true;
        return verifyViaCapability("rtc.call.get", { call: resourceId });
      }
      case "rtc.call":
        return verifyViaCapability("rtc.call.get", { call: resourceId });
      case "forms.form":
        return verifyViaCapability("forms.form.get", { id: resourceId });
      case "sites.site":
      case "sites.project":
        return verifyViaCapability("sites.project.get", { site: resourceId });
      case "calendar.event":
        return verifyViaCapability("calendar.event.get", { event: resourceId });
      case "todos.todo":
      case "todos.item":
        return verifyViaCapability("todos.item.get", { item: resourceId });
      default:
        // Fail closed for unrecognized or unmanaged resource kinds.
        return false;
    }
  }

  function anchorCacheKey(pinned: PinnedAnchor): string {
    const type = normalizeResourceType(pinned.resource.type);
    if (pinned.anchor.kind === "message") {
      return `${pinned.resource.workspace}:${type}:${pinned.resource.id}:conv=${pinned.anchor.conversation}`;
    }
    if (pinned.anchor.kind === "mailPart") {
      return `${pinned.resource.workspace}:${type}:${pinned.resource.id}:mbx=${pinned.anchor.mailboxId}:msg=${pinned.anchor.messageId}`;
    }
    if (pinned.anchor.kind === "decision") {
      return `${pinned.resource.workspace}:${type}:${pinned.anchor.decisionId}`;
    }
    return `${pinned.resource.workspace}:${type}:${pinned.resource.id}`;
  }

  async function canReadSourceAnchorCached(
    context: ExecutionContext,
    pinned: PinnedAnchor,
    cache: Map<string, boolean>,
  ): Promise<boolean> {
    const k = anchorCacheKey(pinned);
    const cached = cache.get(k);
    if (cached !== undefined) return cached;
    const allowed = await canReadSourceAnchor(context, pinned);
    cache.set(k, allowed);
    return allowed;
  }

  /**
   * Checks live source read access on the item itself AND prevents quote laundering via
   * decision-anchored restatements/corrections derived from an unreadable ancestor source (E.14).
   */
  async function canReadEvidenceWithLineage(
    context: ExecutionContext,
    row: StoredDecisionEvidence,
    byId: ReadonlyMap<string, StoredDecisionEvidence>,
    cache: Map<string, boolean>,
  ): Promise<boolean> {
    if (!(await canReadSourceAnchorCached(context, row.anchor, cache))) {
      return false;
    }
    if (normalizeResourceType(row.anchor.resource.type) === DECISION_RESOURCE_TYPE) {
      const lineage = computeLineage(row.id, byId);
      for (const ancestorId of lineage.chainIds) {
        if (ancestorId === row.id) continue;
        const ancestor = byId.get(ancestorId);
        if (!ancestor) continue;
        if (!(await canReadSourceAnchorCached(context, ancestor.anchor, cache))) {
          return false;
        }
      }
    }
    return true;
  }

  async function validateOptionTarget(
    workspaceId: string,
    decisionId: string,
    optionId?: string,
    optionVersion?: number,
  ): Promise<{ optionId?: string; optionVersion?: number }> {
    if (!optionId) {
      if (optionVersion !== undefined) {
        throw new WorkspaceError("invalid_input", "optionVersion requires optionId.");
      }
      return {};
    }
    const opt = await decisionsRepository.getOption(workspaceId, optionId);
    if (!opt || opt.decisionId !== decisionId) {
      throw new WorkspaceError("invalid_input", `Option ${optionId} does not belong to decision ${decisionId}.`);
    }
    const versions = (await decisionsRepository.listOptionVersions(workspaceId, decisionId))
      .filter((v) => v.optionId === opt.id);
    const resolvedVersion = optionVersion ?? opt.currentVersion;
    if (!versions.some((v) => v.version === resolvedVersion)) {
      throw new WorkspaceError("invalid_input", `Option version ${resolvedVersion} does not exist for option ${opt.id}.`);
    }
    return { optionId: opt.id, optionVersion: resolvedVersion };
  }

  /**
   * Server-side anti-spoofing assertion & PROV-O normalization (E.3, E.11).
   * - Never allows `confirmed` or `rejected` directly on initial creation.
   * - Forces `inferred` for any model/extraction run or outside-agent call regardless of payload.
   * - Forces `inferred` when a human attributes a `position` to a DIFFERENT person without a verbatim quote on a text-bearing anchor.
   */
  function normalizeCreationAssertionAndProvenance(
    context: ExecutionContext,
    input: {
      kind: EvidenceKind;
      anchor: PinnedAnchor;
      quote?: PassageAnchorQuote;
      authorId?: string;
      authorKind?: "person" | "agent";
      assertion?: EvidenceAssertion;
      provenance?: Partial<EvidenceProvenance> & { wasGeneratedBy?: Partial<ProvenanceActivity> };
      derivedFrom?: string[];
      confidence?: number;
      basis?: string[];
    },
    recordedAtIso: string,
  ): {
    authorId: string;
    authorKind: "person" | "agent";
    assertion: "stated" | "inferred";
    provenance: EvidenceProvenance;
    basis?: string[];
  } {
    if (input.assertion === "confirmed" || input.assertion === "rejected") {
      throw new WorkspaceError(
        "invalid_input",
        "New evidence items cannot be created directly as confirmed or rejected; use decisions.evidence.confirm on inferred items.",
      );
    }

    const isSystem = context.actor.kind === "system";
    const isOutsideAgent = !isSystem && isOutsideAgentContext(context);
    const requestedActivity = input.provenance?.wasGeneratedBy;
    const isModelOrExtraction =
      requestedActivity?.kind === "extraction_run"
      || Boolean(requestedActivity?.modelId)
      || Boolean(requestedActivity?.useId);
    const isOutsideProvenance = requestedActivity?.kind === "outside_agent";

    const authorId = input.authorId?.trim()
      || input.provenance?.wasAttributedTo?.trim()
      || context.actor.id;
    const authorKind: "person" | "agent" = input.authorKind
      ?? (context.actor.kind === "agent" ? "agent" : "person");

    const effectiveQuote = normalizeAnchorQuote(input.quote) ?? anchorQuoteOf(input.anchor.anchor);
    const hasVerbatimQuoteOnTextAnchor =
      Boolean(effectiveQuote?.exact) && isTextBearingAnchorKind(input.anchor.anchor.kind);

    let assertion: "stated" | "inferred";
    if (isModelOrExtraction || isOutsideAgent || isOutsideProvenance) {
      // E.3: model/extraction/outside-agent inferences are ALWAYS forced to `inferred` (never spoofable).
      assertion = "inferred";
    } else if (input.assertion === "inferred") {
      assertion = "inferred";
    } else if (isSystem) {
      assertion = "stated";
    } else if (input.kind === "position" && authorId !== context.actor.id && !hasVerbatimQuoteOnTextAnchor) {
      // Attributing an unquoted position to someone else without a verbatim quoted anchor cannot be `stated`.
      assertion = "inferred";
    } else {
      assertion = "stated";
    }

    const derivedFrom = uniqueStrings([
      ...(input.provenance?.wasDerivedFrom ?? []),
      ...(input.derivedFrom ?? []),
    ]);

    const rawConfidence = input.confidence ?? input.provenance?.confidence;
    const confidence = rawConfidence !== undefined
      ? Math.max(0, Math.min(1, rawConfidence))
      : (assertion === "inferred" ? 0.5 : undefined);

    const agentId =
      requestedActivity?.agentId
      ?? context.actor.agent?.id
      ?? context.delegation?.client
      ?? (isOutsideAgent ? `mcp:${context.actor.id}` : undefined);

    const activityKind: ProvenanceActivity["kind"] = isModelOrExtraction
      ? "extraction_run"
      : (isOutsideAgent || isOutsideProvenance)
        ? "outside_agent"
        : "person_act";

    const wasGeneratedBy: ProvenanceActivity = {
      kind: activityKind,
      ...(activityKind === "person_act" ? { actorId: context.actor.id } : {}),
      ...(requestedActivity?.actorId && isSystem ? { actorId: requestedActivity.actorId } : {}),
      ...(requestedActivity?.useId ? { useId: requestedActivity.useId } : {}),
      ...(requestedActivity?.modelId ? { modelId: requestedActivity.modelId } : {}),
      ...(requestedActivity?.releaseId ? { releaseId: requestedActivity.releaseId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(context.delegation?.grant ? { delegationId: context.delegation.grant } : requestedActivity?.delegationId ? { delegationId: requestedActivity.delegationId } : {}),
      ...(requestedActivity?.sourcePlatform ? { sourcePlatform: requestedActivity.sourcePlatform } : {}),
    };

    const basis = uniqueStrings(input.basis);
    const effectiveBasis = basis.length > 0
      ? basis
      : assertion === "inferred"
        ? [`${input.anchor.resource.type}:${input.anchor.resource.id}`]
        : undefined;

    const provenance: EvidenceProvenance = {
      wasAttributedTo: authorId,
      wasGeneratedBy,
      wasDerivedFrom: derivedFrom,
      generatedAtTime: recordedAtIso,
      assertion,
      ...(confidence !== undefined ? { confidence } : {}),
    };

    return {
      authorId,
      authorKind,
      assertion,
      provenance,
      ...(effectiveBasis ? { basis: effectiveBasis } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Core Evidence Commands & Queries
  // ---------------------------------------------------------------------------

  async function addEvidence(context: ExecutionContext, input: AddEvidenceCommandInput): Promise<EvidenceItem> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before adding evidence.");
    }
    if (!isPinnedAnchor(input.anchor)) {
      throw new WorkspaceError("invalid_input", "Evidence requires a valid revision-pinned PassageAnchor.");
    }
    if (input.anchor.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "Cannot attach evidence referencing a resource from another workspace.");
    }
    const readable = await canReadSourceAnchor(context, input.anchor);
    if (!readable) {
      throw new WorkspaceError("forbidden", "You do not have read permission on the cited evidence source.");
    }

    const { optionId, optionVersion } = await validateOptionTarget(
      context.workspace,
      decision.id,
      input.optionId,
      input.optionVersion,
    );

    const at = now();
    const recordedAtIso = new Date(at).toISOString();
    const validFrom = parseTimestampMs(input.validFrom, "validFrom") ?? at;
    const validTo = parseTimestampMs(input.validTo, "validTo") ?? null;
    if (validTo !== null && validTo < validFrom) {
      throw new WorkspaceError("invalid_input", "validTo cannot be earlier than validFrom.");
    }

    const quote = normalizeAnchorQuote(input.quote) ?? anchorQuoteOf(input.anchor.anchor);
    const normalized = normalizeCreationAssertionAndProvenance(
      context,
      {
        kind: input.kind,
        anchor: input.anchor,
        quote,
        authorId: input.authorId,
        authorKind: input.authorKind,
        assertion: input.assertion,
        provenance: input.provenance,
        derivedFrom: input.derivedFrom,
        confidence: input.confidence,
        basis: input.basis,
      },
      recordedAtIso,
    );

    const conditions = uniqueStrings(input.conditions);
    const stored: StoredDecisionEvidence = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: decision.id,
      kind: input.kind,
      ...(input.stance ? { stance: input.stance } : {}),
      ...(optionId ? { optionId } : {}),
      ...(optionVersion !== undefined ? { optionVersion } : {}),
      anchor: input.anchor,
      ...(quote ? { quote } : {}),
      authorId: normalized.authorId,
      authorKind: normalized.authorKind,
      validFrom,
      validTo,
      recordedAt: at,
      supersededAt: null,
      assertion: normalized.assertion,
      ...(conditions.length ? { conditions } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.outcomeStepKey?.trim() ? { outcomeStepKey: input.outcomeStepKey.trim() } : {}),
      ...(input.gradedOutcome ? { gradedOutcome: input.gradedOutcome } : {}),
      provenance: normalized.provenance,
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
      ...(normalized.basis?.length ? { basis: normalized.basis } : {}),
      ...(input.metadata && Object.keys(input.metadata).length > 0 ? { metadata: input.metadata } : {}),
    };

    await evidenceRepository.atomically(async (store) => {
      await store.insertEvidence(stored);
      await events.publish(
        context,
        DECISION_EVENTS.evidenceAdded,
        {
          decisionId: decision.id,
          evidenceId: stored.id,
          kind: stored.kind,
          assertion: stored.assertion,
          authorId: stored.authorId,
          ...(stored.stance ? { stance: stored.stance } : {}),
          ...(stored.optionId ? { optionId: stored.optionId } : {}),
          ...(stored.optionVersion !== undefined ? { optionVersion: stored.optionVersion } : {}),
          ...(stored.provenance.wasDerivedFrom.length ? { derivedFrom: stored.provenance.wasDerivedFrom } : {}),
          validFrom: new Date(stored.validFrom).toISOString(),
          recordedAt: recordedAtIso,
        },
        { subject: decision.id },
      );
    });

    // E.2: if a proposal evidence item targets an option version that has no proposedByEvidenceId yet, link it cleanly.
    if (stored.kind === "proposal" && optionId && optionVersion !== undefined) {
      const versions = await decisionsRepository.listOptionVersions(context.workspace, decision.id);
      const matchedVer = versions.find((v) => v.optionId === optionId && v.version === optionVersion);
      if (matchedVer && !matchedVer.proposedByEvidenceId) {
        await decisionsRepository.putOptionVersion({
          ...matchedVer,
          proposedByEvidenceId: stored.id,
        });
      }
    }

    return materializeEvidenceItem(stored);
  }

  /**
   * Bitemporal correction (`decisions.evidence.update`):
   * NEVER overwrites the existing row; closes `supersededAt` / `supersededById` on the prior row
   * and inserts a new versioned row linked via `wasDerivedFrom`, emitting `decisions.evidence.corrected`.
   */
  async function updateEvidence(context: ExecutionContext, input: UpdateEvidenceCommandInput): Promise<EvidenceItem> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const existing = await evidenceRepository.getEvidence(context.workspace, input.evidenceId);
    if (!existing) {
      throw new WorkspaceError("not_found", "Evidence item not found.");
    }
    const decision = await requireEditableDecision(context, existing.decisionId);
    if (existing.supersededAt !== null) {
      throw new WorkspaceError("conflict", "This evidence version has already been superseded; update the current version instead.");
    }
    // E.3: ONLY the person concerned may correct an evidence item representing their own position.
    if (
      context.actor.kind !== "system"
      && existing.kind === "position"
      && existing.authorId !== context.actor.id
    ) {
      throw new WorkspaceError("forbidden", "Only the author of a position may correct their own position.");
    }

    const nextAnchor = input.anchor ?? existing.anchor;
    if (!isPinnedAnchor(nextAnchor)) {
      throw new WorkspaceError("invalid_input", "Updated anchor must be a valid PinnedAnchor.");
    }
    if (nextAnchor.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "Cannot attach evidence referencing a resource from another workspace.");
    }
    if (!(await canReadSourceAnchor(context, nextAnchor))) {
      throw new WorkspaceError("forbidden", "You do not have read permission on the cited evidence source.");
    }

    const { optionId, optionVersion } = await validateOptionTarget(
      context.workspace,
      decision.id,
      input.optionId ?? existing.optionId,
      input.optionVersion ?? (input.optionId ? undefined : existing.optionVersion),
    );

    const at = now();
    const recordedAtIso = new Date(at).toISOString();
    const nextValidFrom = input.validFrom !== undefined
      ? (parseTimestampMs(input.validFrom, "validFrom") ?? existing.validFrom)
      : existing.validFrom;
    const nextValidTo = input.validTo === null
      ? null
      : input.validTo !== undefined
        ? (parseTimestampMs(input.validTo, "validTo") ?? existing.validTo)
        : existing.validTo;
    if (nextValidTo !== null && nextValidTo < nextValidFrom) {
      throw new WorkspaceError("invalid_input", "validTo cannot be earlier than validFrom.");
    }

    const nextQuote = input.quote !== undefined
      ? normalizeAnchorQuote(input.quote)
      : existing.quote ?? anchorQuoteOf(nextAnchor.anchor);
    const isOutside = context.actor.kind !== "system" && isOutsideAgentContext(context);
    const nextAssertion: EvidenceAssertion = isOutside
      ? "inferred"
      : (existing.assertion === "inferred" && context.actor.id === existing.authorId ? "confirmed" : existing.assertion);

    const nextDerivedFrom = uniqueStrings([
      ...existing.provenance.wasDerivedFrom,
      existing.id,
      ...(input.derivedFrom ?? []),
    ]);

    const nextConfidence = input.confidence !== undefined
      ? Math.max(0, Math.min(1, input.confidence))
      : existing.provenance.confidence;

    const nextConditions = input.conditions !== undefined
      ? uniqueStrings(input.conditions)
      : existing.conditions;
    const nextBasis = input.basis !== undefined
      ? uniqueStrings(input.basis)
      : existing.basis;

    const nextId = randomUUID();
    const nextRow: StoredDecisionEvidence = {
      ...existing,
      id: nextId,
      stance: input.stance ?? existing.stance,
      optionId,
      optionVersion,
      anchor: nextAnchor,
      quote: nextQuote,
      validFrom: nextValidFrom,
      validTo: nextValidTo,
      recordedAt: at,
      supersededAt: null,
      supersededById: undefined,
      assertion: nextAssertion,
      ...(nextAssertion === "confirmed" && existing.assertion === "inferred"
        ? { confirmedBy: context.actor.id, confirmedAt: at }
        : {}),
      conditions: nextConditions?.length ? nextConditions : undefined,
      scope: input.scope ?? existing.scope,
      outcomeStepKey: input.outcomeStepKey ?? existing.outcomeStepKey,
      gradedOutcome: input.gradedOutcome ?? existing.gradedOutcome,
      provenance: {
        ...existing.provenance,
        wasGeneratedBy: isOutside
          ? {
            kind: "outside_agent",
            agentId: context.actor.agent?.id ?? context.delegation?.client ?? `mcp:${context.actor.id}`,
            ...(context.delegation?.grant ? { delegationId: context.delegation.grant } : {}),
          }
          : { kind: "person_act", actorId: context.actor.id },
        wasDerivedFrom: nextDerivedFrom,
        generatedAtTime: recordedAtIso,
        assertion: nextAssertion,
        ...(nextConfidence !== undefined ? { confidence: nextConfidence } : {}),
      },
      summary: input.summary !== undefined ? input.summary.trim() : existing.summary,
      basis: nextBasis?.length ? nextBasis : undefined,
      metadata: {
        ...(existing.metadata ?? {}),
        ...(input.metadata ?? {}),
        priorEvidenceId: existing.id,
      },
    };

    await evidenceRepository.atomically(async (store) => {
      const closed = await store.closeEvidenceRecord(context.workspace, existing.id, at, nextId);
      if (!closed) {
        throw new WorkspaceError("conflict", "Evidence item was concurrently modified; please retry.");
      }
      await store.insertEvidence(nextRow);
      await events.publish(
        context,
        DECISION_EVENTS.evidenceCorrected,
        {
          decisionId: decision.id,
          evidenceId: nextId,
          priorEvidenceId: existing.id,
          kind: nextRow.kind,
          assertion: nextRow.assertion,
          authorId: nextRow.authorId,
          recordedAt: recordedAtIso,
        },
        { subject: decision.id },
      );
    });

    return materializeEvidenceItem(nextRow);
  }

  /**
   * Author-only confirmation or rejection of an `inferred` evidence item (`decisions.evidence.confirm`, E.3).
   * - ONLY the author whose position it represents may confirm or reject an inferred item about their own position.
   * - Rejected items remain stored as `assertion: "rejected"` with record time (`rejectedAt`).
   * - Emits `decisions.evidence.confirmed` on confirm, `decisions.evidence.corrected` on reject.
   */
  async function confirmEvidence(
    context: ExecutionContext,
    input: ConfirmEvidenceCommandInput,
  ): Promise<EvidenceItem> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    if (context.actor.kind === "agent") {
      throw new WorkspaceError("forbidden", "Autonomous agents cannot confirm or reject inferred human evidence.");
    }
    const existing = await evidenceRepository.getEvidence(context.workspace, input.evidenceId);
    if (!existing) {
      throw new WorkspaceError("not_found", "Evidence item not found.");
    }
    const decision = await requireReadableDecision(context, existing.decisionId);
    if (existing.supersededAt !== null) {
      throw new WorkspaceError("conflict", "This evidence version has already been superseded.");
    }
    if (existing.assertion !== "inferred") {
      throw new WorkspaceError(
        "conflict",
        `Only inferred evidence items can be confirmed or rejected (current assertion: ${existing.assertion}).`,
      );
    }

    // E.3 strict author-only rule:
    // For positions, ONLY the author whose position it represents may confirm or reject it.
    // For non-position items (e.g. inferred facts/outcomes), the attributed author or decision owner/decider may confirm/reject.
    if (context.actor.kind !== "system") {
      if (existing.kind === "position") {
        if (existing.authorId !== context.actor.id) {
          throw new WorkspaceError(
            "forbidden",
            "Only the person whose position is represented may confirm or reject an inferred position (E.3).",
          );
        }
      } else if (existing.authorId !== context.actor.id && !canManageGovernance(context, decision)) {
        throw new WorkspaceError(
          "forbidden",
          "Only the attributed author, decision owner, or a named decider may confirm or reject this inferred evidence.",
        );
      }
    }

    const at = now();
    const recordedAtIso = new Date(at).toISOString();
    const nextId = randomUUID();
    const isConfirm = input.decision === "confirmed";
    const nextAssertion: EvidenceAssertion = isConfirm ? "confirmed" : "rejected";
    const note = input.note?.trim() || undefined;

    const nextRow: StoredDecisionEvidence = {
      ...existing,
      id: nextId,
      validTo: isConfirm ? existing.validTo : at,
      recordedAt: at,
      supersededAt: null,
      supersededById: undefined,
      assertion: nextAssertion,
      ...(isConfirm
        ? { confirmedBy: context.actor.id, confirmedAt: at }
        : { rejectedBy: context.actor.id, rejectedAt: at }),
      provenance: {
        ...existing.provenance,
        wasGeneratedBy: { kind: "person_act", actorId: context.actor.id },
        wasDerivedFrom: uniqueStrings([...existing.provenance.wasDerivedFrom, existing.id]),
        generatedAtTime: recordedAtIso,
        assertion: nextAssertion,
      },
      metadata: {
        ...(existing.metadata ?? {}),
        priorEvidenceId: existing.id,
        ...(note ? { reviewNote: note } : {}),
      },
    };

    await evidenceRepository.atomically(async (store) => {
      const closed = await store.closeEvidenceRecord(context.workspace, existing.id, at, nextId);
      if (!closed) {
        throw new WorkspaceError("conflict", "Evidence item was already confirmed, rejected, or superseded.");
      }
      await store.insertEvidence(nextRow);
      await events.publish(
        context,
        isConfirm ? DECISION_EVENTS.evidenceConfirmed : DECISION_EVENTS.evidenceCorrected,
        {
          decisionId: decision.id,
          evidenceId: nextId,
          priorEvidenceId: existing.id,
          kind: nextRow.kind,
          assertion: nextAssertion,
          authorId: nextRow.authorId,
          actorId: context.actor.id,
          ...(note ? { note } : {}),
          recordedAt: recordedAtIso,
        },
        { subject: decision.id },
      );
    });

    return materializeEvidenceItem(nextRow);
  }

  /**
   * Bitemporal withdrawal (`decisions.evidence.withdraw`):
   * Ends validity (`validTo`) without overwriting historical record-time rows,
   * preserving `"what did we know before withdrawal"` queries (BP68, DEC-AT-107).
   */
  async function withdrawEvidence(
    context: ExecutionContext,
    input: WithdrawEvidenceCommandInput,
  ): Promise<EvidenceItem> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const existing = await evidenceRepository.getEvidence(context.workspace, input.evidenceId);
    if (!existing) {
      throw new WorkspaceError("not_found", "Evidence item not found.");
    }
    const decision = await requireReadableDecision(context, existing.decisionId);
    if (existing.supersededAt !== null) {
      throw new WorkspaceError("conflict", "This evidence version has already been superseded.");
    }

    if (context.actor.kind !== "system") {
      if (existing.kind === "position") {
        if (existing.authorId !== context.actor.id) {
          throw new WorkspaceError("forbidden", "Only the author of a position may withdraw their own position.");
        }
      } else if (existing.authorId !== context.actor.id && !canManageGovernance(context, decision)) {
        throw new WorkspaceError("forbidden", "Only the author, decision owner, or a named decider may withdraw this evidence.");
      }
    }

    const at = now();
    const recordedAtIso = new Date(at).toISOString();
    const requestedEffective = parseTimestampMs(input.effectiveAt, "effectiveAt") ?? at;
    const effectiveValidTo = Math.max(existing.validFrom, requestedEffective);
    const reason = input.reason?.trim() || undefined;
    const nextId = randomUUID();

    const closedRow: StoredDecisionEvidence = {
      ...existing,
      id: nextId,
      validTo: effectiveValidTo,
      recordedAt: at,
      supersededAt: null,
      supersededById: undefined,
      provenance: {
        ...existing.provenance,
        wasGeneratedBy: context.actor.kind === "system"
          ? existing.provenance.wasGeneratedBy
          : isOutsideAgentContext(context)
            ? {
              kind: "outside_agent",
              agentId: context.actor.agent?.id ?? context.delegation?.client ?? `mcp:${context.actor.id}`,
              ...(context.delegation?.grant ? { delegationId: context.delegation.grant } : {}),
            }
            : { kind: "person_act", actorId: context.actor.id },
        wasDerivedFrom: uniqueStrings([...existing.provenance.wasDerivedFrom, existing.id]),
        generatedAtTime: recordedAtIso,
      },
      metadata: {
        ...(existing.metadata ?? {}),
        withdrawn: true,
        withdrawnBy: context.actor.id,
        withdrawnAt: recordedAtIso,
        ...(reason ? { withdrawReason: reason } : {}),
        priorEvidenceId: existing.id,
      },
    };

    await evidenceRepository.atomically(async (store) => {
      const closed = await store.closeEvidenceRecord(context.workspace, existing.id, at, nextId);
      if (!closed) {
        throw new WorkspaceError("conflict", "Evidence item was already withdrawn or superseded.");
      }
      await store.insertEvidence(closedRow);
      await events.publish(
        context,
        DECISION_EVENTS.evidenceWithdrawn,
        {
          decisionId: decision.id,
          evidenceId: nextId,
          priorEvidenceId: existing.id,
          kind: closedRow.kind,
          authorId: closedRow.authorId,
          validTo: new Date(effectiveValidTo).toISOString(),
          ...(reason ? { reason } : {}),
          recordedAt: recordedAtIso,
        },
        { subject: decision.id },
      );
    });

    return materializeEvidenceItem(closedRow);
  }

  /**
   * Lists evidence for one decision with bitemporal `asOf` / `knownAt` time-travel,
   * cycle-safe `"same source"` origin grouping, deduplicated independent counts (E.4),
   * and live fail-closed source-rights redaction (E.14, DEC-AT-108).
   */
  async function listEvidenceDetailed(
    context: ExecutionContext,
    input: ListEvidenceQueryInput,
  ): Promise<EvidenceListResult> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    const asOfMs = parseTimestampMs(input.asOf, "asOf");
    const knownAtMs = parseTimestampMs(input.knownAt, "knownAt");
    const kinds = input.kind
      ? (Array.isArray(input.kind) ? input.kind : [input.kind])
      : undefined;
    const assertions = input.assertion
      ? (Array.isArray(input.assertion) ? input.assertion : [input.assertion])
      : undefined;

    const currentMs = now();
    const historicalQuery = asOfMs !== undefined || knownAtMs !== undefined;
    const referenceMs = asOfMs ?? currentMs;
    const [filteredRows, allRows, recLabels] = await Promise.all([
      evidenceRepository.listEvidence(context.workspace, decision.id, {
        kinds,
        optionId: input.optionId,
        optionVersion: input.optionVersion,
        assertions,
        includeSuperseded: Boolean(input.includeSuperseded),
        asOfMs,
        knownAtMs,
        limit: Math.min(Math.max(input.limit ?? 200, 1), 500),
      }),
      evidenceRepository.listEvidence(context.workspace, decision.id, {
        includeSuperseded: true,
        limit: 1000,
      }),
      evidenceRepository.listRecommendationLabels(context.workspace, decision.id),
    ]);

    // When neither `asOf` nor `includeSuperseded` nor `knownAt` is requested, hide explicitly withdrawn items
    // while retaining `rejected` items so rejections stay auditable in the live evidence list (E.3).
    const activeRows = (!input.includeSuperseded && !historicalQuery)
      ? filteredRows.filter((row) => !isWithdrawnRow(row, currentMs, false))
      : filteredRows;

    const byId = new Map<string, StoredDecisionEvidence>(allRows.map((r) => [r.id, r]));
    const sourceReadCache = new Map<string, boolean>();

    // Live source-rights check & redaction per item (including anti-laundering lineage checks).
    const resolvedEntries: Array<{
      raw: StoredDecisionEvidence;
      item: EvidenceItem;
      rootOriginId: string;
      redacted: boolean;
      redactedReason?: string;
    }> = [];

    for (const raw of activeRows) {
      const materialized = materializeEvidenceItem(raw);
      const readable = await canReadEvidenceWithLineage(context, raw, byId, sourceReadCache);
      const lineage = computeLineage(raw.id, byId);
      if (readable) {
        resolvedEntries.push({
          raw,
          item: materialized,
          rootOriginId: lineage.rootOriginId,
          redacted: false,
        });
      } else {
        const stub = redactEvidenceItem(materialized);
        resolvedEntries.push({
          raw,
          item: stub.item,
          rootOriginId: lineage.rootOriginId,
          redacted: true,
          redactedReason: stub.reason,
        });
      }
    }

    // Group by independent root origin (E.4: restatements share `"same source"` group and count once).
    const groupedMap = new Map<string, typeof resolvedEntries>();
    for (const entry of resolvedEntries) {
      const bucket = groupedMap.get(entry.rootOriginId) ?? [];
      bucket.push(entry);
      groupedMap.set(entry.rootOriginId, bucket);
    }

    const groups: EvidenceOriginGroup[] = [];
    const entries: EvidenceListEntry[] = [];
    const independentOrigins = new Set<string>();
    const independentConfirmationOrigins = new Set<string>();
    let statedCount = 0;
    let confirmedCount = 0;
    let inferredCount = 0;
    let rejectedCount = 0;
    let redactedCount = 0;

    for (const [rootOriginId, bucket] of groupedMap) {
      const sameSourceGroupId = `origin:${rootOriginId}`;
      const appearancesCount = bucket.length;
      const restatementCount = Math.max(0, appearancesCount - 1);

      // Prefer the root item itself if present in the bucket; otherwise earliest recorded item.
      const primaryIdx = bucket.findIndex((e) => e.raw.id === rootOriginId);
      const primary = primaryIdx >= 0 ? bucket[primaryIdx] : bucket[0];
      const restatements = bucket.filter((e) => e !== primary);

      const groupCountsAsIndependent = bucket.some((e) => countsAsActiveIndependentSupport(e.raw, referenceMs, historicalQuery));
      if (groupCountsAsIndependent) {
        independentOrigins.add(rootOriginId);
      }
      const groupHasConfirmation = bucket.some(
        (e) =>
          countsAsActiveIndependentSupport(e.raw, referenceMs, historicalQuery)
          && (
            (e.raw.kind === "position" && (e.raw.stance === "agree" || e.raw.stance === "agree_with_conditions"))
            || e.raw.kind === "outcome_step"
          ),
      );
      if (groupHasConfirmation) {
        independentConfirmationOrigins.add(rootOriginId);
      }

      groups.push({
        rootOriginId,
        sameSourceGroupId,
        sameSource: restatementCount > 0,
        appearancesCount,
        restatementCount,
        countsAsIndependent: groupCountsAsIndependent,
        primaryItem: primary.item,
        restatements: restatements.map((r) => r.item),
        redacted: primary.redacted,
      });

      for (const e of bucket) {
        if (e.redacted) redactedCount += 1;
        if (e.raw.assertion === "stated") statedCount += 1;
        else if (e.raw.assertion === "confirmed") confirmedCount += 1;
        else if (e.raw.assertion === "inferred") inferredCount += 1;
        else if (e.raw.assertion === "rejected") rejectedCount += 1;

        entries.push({
          item: e.item,
          rootOriginId,
          sameSourceGroupId,
          isRestatement: e !== primary,
          restatementCount,
          appearancesCount,
          redacted: e.redacted,
          ...(e.redactedReason ? { redactedReason: e.redactedReason } : {}),
        });
      }
    }

    return {
      decisionId: decision.id,
      items: entries.map((e) => e.item),
      entries,
      groups,
      summary: {
        totalAppearances: entries.length,
        independentCount: independentOrigins.size,
        independentConfirmations: independentConfirmationOrigins.size,
        statedCount,
        confirmedCount,
        inferredCount,
        rejectedCount,
        redactedCount,
      },
      recommendationLabels: recLabels,
    };
  }

  /**
   * Returns full `EvidenceExplanation` (E.4, E.11) with cycle-safe ancestor lineage chain,
   * root origin ID, restatement appearances, deduplicated independent count, basis, and PROV-O provenance,
   * redacting any item whose cited source the caller cannot currently read.
   */
  async function explainEvidence(
    context: ExecutionContext,
    evidenceId: string,
  ): Promise<EvidenceExplanation> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const target = await evidenceRepository.getEvidence(context.workspace, evidenceId);
    if (!target) {
      throw new WorkspaceError("not_found", "Evidence item not found.");
    }
    await requireReadableDecision(context, target.decisionId);

    const allRows = await evidenceRepository.listEvidence(context.workspace, target.decisionId, {
      includeSuperseded: true,
      limit: 1000,
    });
    const byId = new Map<string, StoredDecisionEvidence>(allRows.map((r) => [r.id, r]));
    const { rootOriginId, chainIds } = computeLineage(target.id, byId);
    const currentMs = now();
    const sourceReadCache = new Map<string, boolean>();

    const sanitize = async (row: StoredDecisionEvidence): Promise<{ item: EvidenceItem; redacted: boolean }> => {
      const mat = materializeEvidenceItem(row);
      const ok = await canReadEvidenceWithLineage(context, row, byId, sourceReadCache);
      if (ok) return { item: mat, redacted: false };
      return { item: redactEvidenceItem(mat).item, redacted: true };
    };

    const targetSanitized = await sanitize(target);

    const lineageChain: EvidenceItem[] = [];
    for (const cid of chainIds) {
      const row = byId.get(cid);
      if (!row) continue;
      lineageChain.push((await sanitize(row)).item);
    }

    // Active (non-superseded, non-withdrawn) restatements sharing the same root origin (excluding target).
    const restatements: EvidenceItem[] = [];
    const independentRootsForClaim = new Set<string>();
    for (const row of allRows) {
      if (row.supersededAt !== null || isWithdrawnRow(row, currentMs)) continue;
      const rowLineage = computeLineage(row.id, byId);
      if (row.id !== target.id && rowLineage.rootOriginId === rootOriginId) {
        restatements.push((await sanitize(row)).item);
      }
      // Count independent stated/confirmed origins supporting the same (kind, optionId, optionVersion) claim.
      const sameClaimScope =
        row.kind === target.kind
        && row.optionId === target.optionId
        && row.optionVersion === target.optionVersion
        && (target.stance === undefined || row.stance === target.stance);
      if (sameClaimScope && countsAsActiveIndependentSupport(row, currentMs)) {
        independentRootsForClaim.add(rowLineage.rootOriginId);
      }
    }

    // Aggregate supporting basis across the non-redacted lineage chain.
    const basisSet = new Set<string>();
    if (!targetSanitized.redacted) {
      for (const b of targetSanitized.item.basis ?? []) basisSet.add(b);
      for (const ancestor of lineageChain) {
        if (ancestor.metadata?.redacted === true) continue;
        for (const b of ancestor.basis ?? []) basisSet.add(b);
      }
      if (basisSet.size === 0 && targetSanitized.item.quote?.exact) {
        basisSet.add(targetSanitized.item.quote.exact);
      }
    }

    return {
      item: targetSanitized.item,
      rootOriginId,
      lineageChain,
      restatements,
      independentCount: independentRootsForClaim.size,
      basis: [...basisSet],
    };
  }

  /**
   * "My inferred positions" review view (E.3, E.14):
   * Strictly scoped to `context.actor.id` ONLY on decisions the caller can currently read.
   * NEVER accepts another user's ID and NEVER exposes another person's positions across decisions.
   */
  async function listMyInferredPositions(
    context: ExecutionContext,
    limit = 100,
  ): Promise<MyInferredEvidenceEntry[]> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const callerId = context.actor.id;
    const rows = await evidenceRepository.listInferredForAuthor(
      context.workspace,
      callerId,
      Math.min(Math.max(limit, 1), 200),
    );
    const currentMs = now();
    const out: MyInferredEvidenceEntry[] = [];
    const sourceReadCache = new Map<string, boolean>();
    const decisionRowsCache = new Map<string, Map<string, StoredDecisionEvidence>>();
    for (const row of rows) {
      if (isWithdrawnRow(row, currentMs)) continue;
      const decision = await decisionsRepository.getDecision(context.workspace, row.decisionId);
      if (!decision || !canReadDecision(context, decision)) continue;
      let byId = decisionRowsCache.get(row.decisionId);
      if (!byId) {
        const allForDec = await evidenceRepository.listEvidence(context.workspace, row.decisionId, {
          includeSuperseded: true,
          limit: 1000,
        });
        byId = new Map(allForDec.map((r) => [r.id, r]));
        decisionRowsCache.set(row.decisionId, byId);
      }
      const readable = await canReadEvidenceWithLineage(context, row, byId, sourceReadCache);
      const mat = materializeEvidenceItem(row);
      out.push({
        decisionId: decision.id,
        decisionQuestion: decision.question,
        decisionState: decision.state,
        item: readable ? mat : redactEvidenceItem(mat).item,
        redacted: !readable,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // E.2 Recommendation Learning Labels Persistence (called on `decisions.decide`)
  // ---------------------------------------------------------------------------

  async function recordRecommendationLabelsForDecision(
    workspaceId: string,
    decision: StoredDecision,
    chosenOptionId: string,
    chosenOptionVersion: number | null,
    decidedAtMs: number,
  ): Promise<StoredRecommendationLabel[]> {
    if (!decision.recommendations.length) return [];
    const versions = await decisionsRepository.listOptionVersions(workspaceId, decision.id);
    const saved: StoredRecommendationLabel[] = [];
    const at = now();

    for (const rec of decision.recommendations) {
      const label = classifyRecommendationAdoption(
        rec.optionId,
        rec.optionVersion,
        chosenOptionId,
        chosenOptionVersion,
      );
      const recVer = versions.find((v) => v.optionId === rec.optionId && v.version === rec.optionVersion);
      const chosenVer = chosenOptionVersion !== null
        ? versions.find((v) => v.optionId === chosenOptionId && v.version === chosenOptionVersion)
        : undefined;

      const row: StoredRecommendationLabel = {
        id: randomUUID(),
        workspaceId,
        decisionId: decision.id,
        recommendationId: rec.id,
        optionId: rec.optionId,
        recommendedVersion: rec.optionVersion,
        chosenOptionId,
        ...(chosenOptionVersion !== null ? { chosenVersion: chosenOptionVersion } : {}),
        adoptionLabel: label,
        ...(label === "modified_then_adopted" && chosenOptionVersion !== null
          ? {
            preferencePair: {
              optionId: rec.optionId,
              recommendedVersion: rec.optionVersion,
              finalVersion: chosenOptionVersion,
              ...(recVer?.summary ? { recommendedSummary: recVer.summary } : {}),
              ...(chosenVer?.summary ? { finalSummary: chosenVer.summary } : {}),
              ...(chosenVer?.proposedByEvidenceId ? { proposingEvidenceId: chosenVer.proposedByEvidenceId } : {}),
            },
          }
          : {}),
        byId: rec.by,
        byKind: rec.byKind ?? "person",
        ...(rec.onBehalfOf ? { onBehalfOf: rec.onBehalfOf } : {}),
        decidedAt: decidedAtMs,
        recordedAt: at,
      };
      await evidenceRepository.putRecommendationLabel(row);
      saved.push(row);
    }
    return saved;
  }

  // ---------------------------------------------------------------------------
  // DECISION_EVIDENCE_PORT (Z.17 — Cross-module port for BP77, BP90, BP92, BP54)
  // ---------------------------------------------------------------------------

  const evidencePort: DecisionEvidencePort = {
    async addEvidence(context: ExecutionContext, input: AddDecisionEvidenceInput): Promise<EvidenceItem> {
      return addEvidence(context, input);
    },

    async confirmEvidence(
      context: ExecutionContext,
      evidenceId: string,
      decision: "confirmed" | "rejected",
      note?: string,
    ): Promise<EvidenceItem> {
      return confirmEvidence(context, { evidenceId, decision, note });
    },

    async withdrawEvidence(context: ExecutionContext, evidenceId: string, reason?: string): Promise<EvidenceItem> {
      return withdrawEvidence(context, { evidenceId, reason });
    },

    async listEvidence(
      context: ExecutionContext,
      decisionId: string,
      filter?: DecisionEvidenceListFilter,
    ): Promise<EvidenceItem[]> {
      const detailed = await listEvidenceDetailed(context, { ...(filter ?? {}), decisionId });
      return detailed.items;
    },

    async setStance(context: ExecutionContext, input: SetDecisionStanceInput): Promise<EvidenceItem> {
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const decision = await requireReadableDecision(context, input.decisionId);
      if (!PRE_DECISION_STATES.has(decision.state)) {
        throw new WorkspaceError("conflict", "Stances can only be set while a decision is open, preparing, or ready.");
      }
      if (!isPinnedAnchor(input.anchor)) {
        throw new WorkspaceError("invalid_input", "A stance requires a valid pinned PassageAnchor.");
      }
      if (!(await canReadSourceAnchor(context, input.anchor))) {
        throw new WorkspaceError("forbidden", "You do not have read permission on the proposal source.");
      }
      const { optionId, optionVersion } = await validateOptionTarget(
        context.workspace,
        decision.id,
        input.optionId,
        input.optionVersion,
      );

      const at = now();
      const recordedAtIso = new Date(at).toISOString();
      const existingRows = await evidenceRepository.listEvidence(context.workspace, decision.id, {
        kinds: ["position"],
        optionId,
        optionVersion,
      });
      const priorActive = existingRows.find(
        (r) => r.authorId === context.actor.id && r.supersededAt === null && !isWithdrawnRow(r, at) && r.assertion !== "rejected",
      );

      const isAgent = context.actor.kind === "agent" || Boolean(context.actor.agent) || Boolean(context.delegation);
      const derivedFrom = uniqueStrings([
        ...(priorActive ? [priorActive.id] : []),
        ...(input.proposalEvidenceId ? [input.proposalEvidenceId] : []),
      ]);
      const quote = normalizeAnchorQuote(input.quote) ?? anchorQuoteOf(input.anchor.anchor);
      const conditions = uniqueStrings(input.conditions);
      const nextId = randomUUID();

      const nextRow: StoredDecisionEvidence = {
        id: nextId,
        workspaceId: context.workspace,
        decisionId: decision.id,
        kind: "position",
        stance: input.stance,
        optionId,
        optionVersion,
        anchor: input.anchor,
        ...(quote ? { quote } : {}),
        authorId: context.actor.id,
        authorKind: isAgent ? "agent" : "person",
        validFrom: at,
        validTo: null,
        recordedAt: at,
        supersededAt: null,
        assertion: "stated",
        ...(conditions.length ? { conditions } : {}),
        provenance: {
          wasAttributedTo: context.actor.id,
          wasGeneratedBy: {
            kind: isAgent ? "outside_agent" : "person_act",
            actorId: context.actor.id,
            ...(isAgent ? { agentId: context.actor.agent?.id ?? context.delegation?.client ?? `agent:${context.actor.id}` } : {}),
            ...(context.delegation?.grant ? { delegationId: context.delegation.grant } : {}),
            ...(input.sourcePlatform ? { sourcePlatform: input.sourcePlatform } : {}),
          },
          wasDerivedFrom: derivedFrom,
          generatedAtTime: recordedAtIso,
          assertion: "stated",
        },
        ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
        metadata: {
          ...(input.proposalEvidenceId ? { proposalEvidenceId: input.proposalEvidenceId } : {}),
          ...(input.sourcePlatform ? { sourcePlatform: input.sourcePlatform } : {}),
          ...(priorActive ? { priorEvidenceId: priorActive.id } : {}),
          quickStance: true,
        },
      };

      await evidenceRepository.atomically(async (store) => {
        if (priorActive) {
          // Bitemporally close prior stance validity without overwriting history (BP68):
          // priorClosedId stays open in record time (`supersededAt: null`) with `validTo: at`
          // so `asOf < at` historical queries see the prior stance while current queries see only the new one.
          const priorClosedId = randomUUID();
          await store.closeEvidenceRecord(context.workspace, priorActive.id, at, priorClosedId);
          await store.insertEvidence({
            ...priorActive,
            id: priorClosedId,
            validTo: at,
            recordedAt: at,
            supersededAt: null,
            provenance: {
              ...priorActive.provenance,
              wasDerivedFrom: uniqueStrings([...priorActive.provenance.wasDerivedFrom, priorActive.id]),
              generatedAtTime: recordedAtIso,
            },
            metadata: {
              ...(priorActive.metadata ?? {}),
              withdrawn: true,
              replacedByStanceId: nextId,
              priorEvidenceId: priorActive.id,
            },
          });
        }
        await store.insertEvidence(nextRow);
        await events.publish(
          context,
          priorActive ? DECISION_EVENTS.evidenceCorrected : DECISION_EVENTS.evidenceAdded,
          {
            decisionId: decision.id,
            evidenceId: nextId,
            ...(priorActive ? { priorEvidenceId: priorActive.id } : {}),
            kind: "position",
            stance: input.stance,
            assertion: "stated",
            authorId: context.actor.id,
            optionId,
            optionVersion,
            validFrom: recordedAtIso,
            recordedAt: recordedAtIso,
          },
          { subject: decision.id },
        );
      });

      return materializeEvidenceItem(nextRow);
    },

    async withdrawStance(
      context: ExecutionContext,
      input: { decisionId: string; optionId: string; optionVersion?: number },
    ): Promise<void> {
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const decision = await requireReadableDecision(context, input.decisionId);
      const at = now();
      const rows = await evidenceRepository.listEvidence(context.workspace, decision.id, {
        kinds: ["position"],
        optionId: input.optionId,
        optionVersion: input.optionVersion,
      });
      const ownActive = rows.filter(
        (r) => r.authorId === context.actor.id && r.supersededAt === null && !isWithdrawnRow(r, at) && r.assertion !== "rejected",
      );
      for (const row of ownActive) {
        await withdrawEvidence(context, { evidenceId: row.id, reason: "Stance withdrawn by author." });
      }
    },

    async recordOutcomeEvidence(
      context: ExecutionContext,
      input: {
        decisionId: string;
        stepKey: string;
        gradedOutcome: GradedOutcomeState;
        anchor: PinnedAnchor;
        provenance: EvidenceProvenance;
        validFrom?: string;
        validTo?: string;
        summary?: string;
        externalRecord?: ExternalRecordReference;
        metadata?: Record<string, unknown>;
      },
    ): Promise<EvidenceItem> {
      const item = await addEvidence(context, {
        decisionId: input.decisionId,
        kind: "outcome_step",
        anchor: input.anchor,
        validFrom: input.validFrom,
        validTo: input.validTo,
        assertion: input.provenance.assertion === "inferred" ? "inferred" : "stated",
        outcomeStepKey: input.stepKey,
        gradedOutcome: input.gradedOutcome,
        provenance: input.provenance,
        summary: input.summary,
        metadata: {
          ...(input.metadata ?? {}),
          ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
        },
      });

      // Keep the decision record's `outcomeSteps` summary synchronized with confirmed/stated outcome evidence (E.6).
      if (item.assertion === "stated" || item.assertion === "confirmed") {
        const stored = await decisionsRepository.getDecision(context.workspace, input.decisionId);
        if (stored) {
          const stepState: OutcomeStepState = {
            stepKey: input.stepKey,
            status: input.gradedOutcome === "unknown" ? "unknown" : "completed",
            gradedOutcome: input.gradedOutcome,
            recordedAt: item.recordedAt,
            evidenceId: item.id,
            ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
            ...(input.summary ? { note: input.summary } : {}),
          };
          const nextSteps = [
            ...stored.outcomeSteps.filter((s) => s.stepKey !== input.stepKey),
            stepState,
          ];
          await decisionsRepository.putDecision({
            ...stored,
            outcomeSteps: nextSteps,
            version: stored.version + 1,
            updatedAt: now(),
          });
        }
      }

      return item;
    },
  };

  return {
    addEvidence,
    updateEvidence,
    confirmEvidence,
    withdrawEvidence,
    listEvidenceDetailed,
    explainEvidence,
    listMyInferredPositions,
    recordRecommendationLabelsForDecision,
    canReadSourceAnchor,
    evidencePort,
  };
}

export type DecisionEvidenceService = ReturnType<typeof createDecisionEvidenceService>;
