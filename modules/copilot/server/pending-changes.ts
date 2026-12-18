import { randomUUID } from "node:crypto";
import { administrationLeftOut, type Availability, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  capPriorityForProvenance,
  computeDocumentFacts,
  computeRequestFacts,
  DEFAULT_DETAIL_DELETE_CELLS,
  DEFAULT_DETAIL_DELETE_PARAGRAPHS,
  evaluateDetailReviewGate,
  PENDING_CHANGES_AUTONOMOUS_SETTING,
  PENDING_CHANGES_DELETE_CELLS_SETTING,
  PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING,
  PENDING_CHANGES_OWN_REQUESTS_SETTING,
  pendingChangeCapabilities as ids,
  pendingChangeDecisionLabelSchema,
  pendingChangeModes,
  pendingChangeStatuses,
  pendingChangeViewSchema,
  directSecretaryEditViewSchema,
  promptInjectionFlagStatuses,
  promptInjectionFlagViewSchema,
  type PendingChangeComputedFacts,
  type PendingChangeDecisionLabel,
  type PendingChangePriority,
  type PendingChangeProvenance,
  type PendingChangeShownSnapshot,
  type PendingChangeStatus,
  type PendingChangeView,
  type PromptInjectionFlagView,
} from "@open-workspace/core/pending-changes";
import { agentCall } from "@open-workspace/server-core/agents";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";
import type { LearningCapturePort, LearningGovernancePort } from "@open-workspace/server-core/learning";
import type { Notifications } from "@open-workspace/server-core/notifications";
import {
  directSecretaryEditViewFromRecord,
  pendingChangeViewFromRecord,
  promptInjectionFlagViewFromRecord,
  type PendingChangeRecord,
  type PendingChangesPort,
  type PendingChangesRepository,
  type PendingChangeWorktreePort,
  type PromptInjectionFlagRecord,
} from "@open-workspace/server-core/pending-changes";
import { scanPromptInjection } from "@open-workspace/server-core/prompt-injection";
import { contentDigest, type Requests } from "@open-workspace/server-core/requests";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { DecisionAgentReviewPort, DecisionSourcePort } from "@open-workspace/server-core/projects";

/*
 * Unified Pending Changes & Prompt-Injection Defense (BP60; Part N, N.1–N.8; revising AP5).
 *
 * Brings document worktrees (Office) and non-document confirmation requests (AP3) into one human review surface:
 *   - Narrowing initiation settings (`ownRequests` default direct, `autonomous` default pending; lower layers may only tighten).
 *   - Deterministic server-computed facts (never trusted from the LLM) and mandatory detail-review gate for high-impact
 *     or external-content changes (`requiresDetailReview` refuses card-only confirm until `markOpened`).
 *   - AGP-052 hard invariant: an agent NEVER confirms, marks opened, requests changes on, or undoes its own pending change.
 *   - Ingestion-time Prompt-Injection Detector flagging suspicious content sources and blocking automated proposals until
 *     a human explicitly clears the flag (audited).
 *   - Full decision-label capture (`detail_confirm`, `card_confirm` + sampled review, `preference_pair` highest,
 *     `multi_turn` high, `negative` high, `expired` low) recording exact `shownSnapshot` & `fingerprint` in audit
 *     and forwarding signals into BP54 `LEARNING_CAPTURE`.
 */

const scopes = ["organization", "department", "group", "user"] as ServerConfigDefinition["scopes"];

export const pendingChangeSettings: ServerConfigDefinition[] = [
  {
    key: PENDING_CHANGES_OWN_REQUESTS_SETTING,
    version: 1,
    type: "enum",
    options: [...pendingChangeModes],
    optionLabels: { pending: "Pending change (worktree)", direct: "Direct edit with one-step undo" },
    default: "direct",
    scopes,
    narrows: true,
    floor: true,
    effect: "live",
    label: "Own secretary document requests",
    description: "Whether document edits requested directly in conversation with your own secretary write directly with one-step undo (direct) or go to a worktree for confirmation (pending). Lower layers may only make this stricter.",
  },
  {
    key: PENDING_CHANGES_AUTONOMOUS_SETTING,
    version: 1,
    type: "enum",
    options: [...pendingChangeModes],
    optionLabels: { pending: "Pending change (worktree)", direct: "Direct where rules allow" },
    default: "pending",
    scopes,
    narrows: true,
    floor: true,
    organizationMayLoosenDefault: true,
    effect: "live",
    label: "Autonomous agent document edits",
    description: "Whether autonomous edits by a person's own secretary or personal flow on personal documents go to a worktree for confirmation (pending, default) or write directly where agent rules allow. Outside MCP/OAuth/browser agents and Shared Drive edits always go to a worktree (pending). Lower layers below organization may only make this stricter.",
  },
  {
    key: PENDING_CHANGES_DELETE_CELLS_SETTING,
    version: 1,
    type: "integer",
    default: DEFAULT_DETAIL_DELETE_CELLS,
    minimum: 1,
    maximum: 10000,
    scopes,
    narrows: true,
    floor: true,
    organizationMayLoosenDefault: true,
    effect: "live",
    label: "Detail-review cell deletion threshold",
    description: "Number of removed spreadsheet cells above which a pending change requires opening details before confirmation (default 50). Lower layers may only lower this threshold.",
  },
  {
    key: PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING,
    version: 1,
    type: "integer",
    default: DEFAULT_DETAIL_DELETE_PARAGRAPHS,
    minimum: 1,
    maximum: 1000,
    scopes,
    narrows: true,
    floor: true,
    organizationMayLoosenDefault: true,
    effect: "live",
    label: "Detail-review paragraph deletion threshold",
    description: "Number of removed document paragraphs above which a pending change requires opening details before confirmation (default 10). Lower layers may only lower this threshold.",
  },
];

export interface PendingChangesServiceOptions {
  repository: PendingChangesRepository | undefined;
  configuration: ConfigurationService;
  registry: CapabilityRegistry;
  requests?: Requests;
  audit?: AuditRepository;
  events?: Events;
  notifications?: Notifications;
  learningCapture?: LearningCapturePort;
  learningGovernance?: () => LearningGovernancePort | undefined;
  worktrees?: () => PendingChangeWorktreePort | undefined;
  trustedDomains?: () => TrustedDomains | undefined;
  decisionSources?: () => DecisionSourcePort | undefined;
  decisionAgentReview?: () => DecisionAgentReviewPort | undefined;
  resolveModelSource?: (workspace: string, correlationId?: string) => { modelId?: string; provider?: string } | undefined;
  now?: () => number;
}

const humanOnlyLeftOut = {
  automation: "Reviewing, confirming, requesting changes, discarding, or undoing a pending change is always a signed-in person's own decision, never an automated flow step.",
} as const;

const PENDING_RESOURCE = "copilot.pending_change";
const PENDING_DECISION_REF_TYPE = "copilot.pendingChange";
const INJECTION_RESOURCE = "copilot.injection_flag";

function memberOnlyAvailability(context: ExecutionContext): Availability {
  if (context.role === "guest") return { state: "not_enabled", reason: "Guests do not have Workspace Agent pending changes." };
  if (context.actor.kind === "service") return { state: "not_enabled", reason: "Service accounts cannot review or confirm a person's pending changes." };
  return { state: "ready" };
}

function assertMemberCaller(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access Workspace Agent pending changes.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access or confirm a person's pending changes.");
  }
}

function assertHumanPerson(context: ExecutionContext, action: string): void {
  assertMemberCaller(context);
  if (agentCall(context) || Boolean(context.flowStep) || context.channel === "automation" || context.actor.kind !== "person") {
    throw new WorkspaceError("forbidden", `Only a signed-in person may ${action}: an agent, automated flow, app, or service account never confirms or decides its own pending change.`, {
      detail: { resolution: "approve_yourself" },
    });
  }
}

function isSampledForReview(fingerprint: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const bucket = Number.parseInt(fingerprint.slice(0, 4), 16);
  return Number.isFinite(bucket) && bucket % 10 === 0;
}

export function createPendingChangesService(options: PendingChangesServiceOptions): {
  port: PendingChangesPort;
  capabilities: Capability[];
} {
  const { repository, configuration, registry, requests, audit, events, notifications, learningCapture } = options;
  const now = options.now ?? Date.now;
  // Tracks AP3 request IDs currently being decided through `copilot.pendingchange.confirm`/`discard`
  // so the AP3 listener does not duplicate audit records, learning signals, or events.
  const inFlightRequestDecisions = new Set<string>();

  function requireStore(): PendingChangesRepository {
    if (!repository) throw new WorkspaceError("not_configured", "Pending changes storage is not configured on this server.");
    return repository;
  }

  async function orgDomainsFor(workspaceId: string): Promise<string[]> {
    const port = options.trustedDomains?.();
    if (!port?.verifiedDomains) return [];
    try {
      return await port.verifiedDomains(workspaceId);
    } catch {
      // Fail closed: empty verified domains treats external-looking recipients as external.
      return [];
    }
  }

  async function lookupSensitivityLabels(
    workspaceId: string,
    fileId: string,
  ): Promise<{ labels: Array<{ labelId: string; name?: string }>; lookupFailed: boolean }> {
    const gov = options.learningGovernance?.();
    if (!gov) return { labels: [], lookupFailed: false };
    try {
      const labels = await gov.fileSensitivityLabels(workspaceId, fileId);
      return { labels, lookupFailed: false };
    } catch {
      // Fail closed: caller forces detail review and skips learning capture when sensitivity status is unknown.
      return { labels: [], lookupFailed: true };
    }
  }

  function applyFailClosedGate(
    gate: { requiresDetailReview: boolean; reasons: string[] },
    lookupFailed: boolean,
  ): { requiresDetailReview: boolean; reasons: string[] } {
    if (!lookupFailed) return gate;
    return {
      requiresDetailReview: true,
      reasons: [...gate.reasons, "Sensitivity label status could not be verified; review details before confirming"],
    };
  }

  function computeConfirmDecisionLabel(
    record: PendingChangeRecord,
    at: number,
    opts?: { fromCard?: boolean; sampleForReview?: boolean },
  ): PendingChangeDecisionLabel {
    const knownAt = record.knownAt ?? record.createdAt ?? at;
    if (record.editedBeforeConfirm) {
      return {
        kind: "preference_pair",
        weight: "highest",
        detailOpened: record.detailOpenedAt !== undefined,
        comparisonOpened: record.comparisonOpenedAt !== undefined,
        changesRequestedCount: record.changesRequestedCount,
        recordedAt: at,
        knownAt,
      };
    }
    if (record.changesRequestedCount > 0) {
      return {
        kind: "multi_turn",
        weight: "high",
        detailOpened: record.detailOpenedAt !== undefined,
        comparisonOpened: record.comparisonOpenedAt !== undefined,
        changesRequestedCount: record.changesRequestedCount,
        recordedAt: at,
        knownAt,
      };
    }
    if (record.detailOpenedAt !== undefined && opts?.fromCard !== true) {
      return {
        kind: "detail_confirm",
        weight: "high",
        detailOpened: true,
        comparisonOpened: record.comparisonOpenedAt !== undefined,
        changesRequestedCount: 0,
        recordedAt: at,
        knownAt,
      };
    }
    return {
      kind: "card_confirm",
      weight: "medium",
      sampledForReview: isSampledForReview(record.fingerprint, opts?.sampleForReview),
      detailOpened: record.detailOpenedAt !== undefined,
      comparisonOpened: record.comparisonOpenedAt !== undefined,
      changesRequestedCount: 0,
      recordedAt: at,
      knownAt,
    };
  }

  async function thresholdsFor(workspaceId: string, userId: string) {
    const places = placesOf(workspaceId, userId);
    const [detailDeleteCells, detailDeleteParagraphs] = await Promise.all([
      configuration.value<number>(PENDING_CHANGES_DELETE_CELLS_SETTING, places).catch(() => undefined),
      configuration.value<number>(PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING, places).catch(() => undefined),
    ]);
    return {
      detailDeleteCells: detailDeleteCells ?? DEFAULT_DETAIL_DELETE_CELLS,
      detailDeleteParagraphs: detailDeleteParagraphs ?? DEFAULT_DETAIL_DELETE_PARAGRAPHS,
    };
  }

  async function enrichView(record: PendingChangeRecord): Promise<PendingChangeView> {
    if (record.worktreeId && record.targetKind === "drive.file") {
      const sibling = await options.worktrees?.()?.siblingWorktreeInfo(record.workspaceId, record.targetId, record.worktreeId).catch(() => undefined);
      if (sibling) {
        return pendingChangeViewFromRecord(record, { siblingWorktreeCount: sibling.count, siblingConflict: sibling.hasConflict });
      }
    }
    return pendingChangeViewFromRecord(record);
  }

  async function writePendingAudit(
    context: ExecutionContext,
    capability: string,
    record: PendingChangeRecord,
    decisionLabel?: PendingChangeDecisionLabel,
  ): Promise<void> {
    if (!audit) return;
    const shown = JSON.parse(record.shownSnapshotJson) as PendingChangeShownSnapshot;
    await audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        resource: { workspace: context.workspace, type: PENDING_RESOURCE, id: record.id },
        parent: { workspace: context.workspace, type: record.targetKind, id: record.targetId },
        pendingChange: {
          id: record.id,
          fingerprint: record.fingerprint,
          ...(decisionLabel ? { decisionLabel: { kind: decisionLabel.kind, weight: decisionLabel.weight, ...(decisionLabel.sampledForReview !== undefined ? { sampledForReview: decisionLabel.sampledForReview } : {}) } } : {}),
          shownSummary: shown.summary,
          shownFacts: shown.computedFacts.summaryLines,
          requiresDetailReview: record.requiresDetailReview,
          detailOpened: record.detailOpenedAt !== undefined,
          comparisonOpened: record.comparisonOpenedAt !== undefined,
          ...(record.knownAt !== undefined ? { knownAt: record.knownAt } : {}),
        },
      },
    }).catch(() => undefined);
  }

  async function writeInjectionAudit(
    context: ExecutionContext,
    capability: string,
    outcome: "done" | "forbidden",
    flag: PromptInjectionFlagRecord,
    action: "flagged" | "cleared",
  ): Promise<void> {
    if (!audit) return;
    await audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        resource: { workspace: context.workspace, type: INJECTION_RESOURCE, id: flag.id },
        promptInjection: {
          flagId: flag.id,
          sourceKind: flag.sourceKind,
          sourceId: flag.sourceId,
          outsideOrg: flag.outsideOrg,
          matchedRules: JSON.parse(flag.matchedRulesJson) as string[],
          action,
          ...(flag.clearReason ? { clearReason: flag.clearReason } : {}),
        },
      },
    }).catch(() => undefined);
  }

  function attachModelSource(
    context: ExecutionContext,
    provenance: PendingChangeProvenance,
    explicit?: { modelId?: string; provider?: string },
  ): PendingChangeProvenance {
    const resolved = (!explicit?.modelId && !provenance.modelId)
      ? options.resolveModelSource?.(context.workspace, context.correlationId)
      : undefined;
    const modelId = explicit?.modelId ?? provenance.modelId ?? resolved?.modelId;
    const provider = explicit?.provider ?? provenance.provider ?? resolved?.provider;
    return {
      ...provenance,
      ...(modelId ? { modelId } : {}),
      ...(provider ? { provider } : {}),
    };
  }

  async function notifyPendingChangeAttention(
    context: ExecutionContext,
    record: PendingChangeRecord,
    facts: PendingChangeComputedFacts,
    provenance: PendingChangeProvenance,
  ): Promise<void> {
    if (!notifications) return;
    const isFile = record.targetKind === "drive.file";
    const isDecision = record.targetKind === "projects.decision";
    const fileHref = isFile ? `/#/file/${encodeURIComponent(record.targetId)}` : undefined;
    const decisionHref = isDecision ? `/#/projects/${encodeURIComponent(record.targetId)}` : undefined;
    const secondLevelLinks = isFile
      ? [
        { kind: "diff" as const, label: "Compare changes", href: fileHref! },
        { kind: "document" as const, label: record.targetLabel || "Open document", href: fileHref! },
      ]
      : isDecision
        ? [{ kind: "other" as const, label: "Open decision", href: decisionHref! }]
        : record.requestId
          ? [{ kind: "approval" as const, label: "Open request", href: `/#/requests/${encodeURIComponent(record.requestId)}` }]
          : [{ kind: "other" as const, label: "Pending changes", href: "/#/agent" }];
    await notifications.notify(context, {
      recipients: [record.ownerUserId],
      includeActor: true,
      app: "copilot",
      category: "pending_change",
      key: `copilot.pending_change:${record.id}:${record.fingerprint}`,
      title: { id: "copilot.notify.pendingChange.title", params: { summary: record.summary } },
      body: { id: "copilot.notify.pendingChange.body", params: { facts: facts.summaryLines.join(" · ") || record.summary } },
      link: fileHref ?? decisionHref ?? (record.requestId ? `/#/requests/${encodeURIComponent(record.requestId)}` : "/#/agent"),
      resource: { type: PENDING_RESOURCE, id: record.id },
      urgency: record.priority === "P0" || record.priority === "P1" ? "high" : "normal",
      attention: {
        kind: "copilot.pending_change",
        level: record.priority,
        decision: true,
        requiresDetailReview: record.requiresDetailReview,
        account: record.summary,
        facts,
        provenance,
        canUndo: record.canUndo,
        effect: {
          summary: facts.summaryLines.join("; ") || record.summary,
          ...(facts.recipients?.length ? { affected: facts.recipients } : record.targetLabel ? { affected: [record.targetLabel] } : {}),
          outsideOrg: Boolean(provenance.outsideOrg || facts.outsideOrg || facts.reachesExternal),
          ...(record.conflictMessage ? { conflicts: [record.conflictMessage] } : {}),
          canUndo: record.canUndo,
          undoNote: record.canUndo ? "Can be undone in one step after confirmation." : "Cannot be undone once confirmed.",
        },
        actions: [
          {
            id: "confirm",
            label: "Confirm",
            capability: ids.confirm,
            input: { id: record.id },
            fingerprint: record.fingerprint,
            primary: true,
            style: "primary",
          },
          {
            id: "discard",
            label: "Discard",
            capability: ids.discard,
            input: { id: record.id },
            fingerprint: record.fingerprint,
            destructive: true,
            style: "destructive",
          },
        ],
        secondLevelLinks,
      },
    }).catch(() => undefined);
  }

  async function notifySampledReviewAttention(
    context: ExecutionContext,
    record: PendingChangeRecord,
    decisionLabel: PendingChangeDecisionLabel,
  ): Promise<void> {
    if (!notifications || decisionLabel.kind !== "card_confirm" || decisionLabel.sampledForReview !== true) return;
    const facts = JSON.parse(record.computedFactsJson) as PendingChangeComputedFacts;
    const provenance = JSON.parse(record.provenanceJson) as PendingChangeProvenance;
    const isFile = record.targetKind === "drive.file";
    const href = isFile ? `/#/file/${encodeURIComponent(record.targetId)}` : "/#/agent";
    await notifications.notify(context, {
      recipients: [record.ownerUserId],
      includeActor: true,
      app: "copilot",
      category: "review",
      key: `copilot.pending_change.sampled:${record.id}`,
      title: { id: "copilot.notify.sampledReview.title", params: { summary: record.summary } },
      body: { id: "copilot.notify.sampledReview.body" },
      link: href,
      resource: { type: PENDING_RESOURCE, id: record.id },
      attention: {
        kind: "copilot.pending_change",
        level: "P2",
        levelReason: "Sampled card-only confirmation for quality verification (Part N.6)",
        decision: true,
        requiresDetailReview: false,
        account: `Card-only confirmation sampled for verification: ${record.summary}`,
        facts,
        provenance,
        canUndo: record.canUndo,
        effect: {
          summary: facts.summaryLines.join("; ") || record.summary,
          ...(record.targetLabel ? { affected: [record.targetLabel] } : {}),
          outsideOrg: Boolean(provenance.outsideOrg || facts.outsideOrg),
          canUndo: record.canUndo,
          undoNote: record.canUndo ? "Use Undo if this confirmed change should be reverted." : "This action cannot be undone.",
        },
        actions: record.canUndo
          ? [{
            id: "undo",
            label: "Undo change",
            capability: ids.undo,
            input: { id: record.id, kind: "pending_change" },
            fingerprint: record.fingerprint,
            style: "outlined",
          }]
          : [],
        secondLevelLinks: [{ kind: isFile ? "diff" : "other", label: isFile ? "Review change in document" : "Open pending changes", href }],
      },
    }).catch(() => undefined);
  }

  async function emitLearningSignal(
    context: ExecutionContext,
    record: PendingChangeRecord,
    decisionLabel: PendingChangeDecisionLabel,
    draftContent?: unknown,
    editedContent?: unknown,
  ): Promise<void> {
    if (!learningCapture) return;
    const facts = JSON.parse(record.computedFactsJson) as PendingChangeComputedFacts;
    const provenance = JSON.parse(record.provenanceJson) as PendingChangeProvenance;
    const outcome = decisionLabel.kind === "preference_pair"
      ? "edited"
      : (decisionLabel.kind === "negative" || decisionLabel.kind === "expired")
        ? "rejected"
        : "accepted";
    const capabilityId = record.worktreeId
      ? "office.worktree.merge"
      : (facts.capability ?? ids.confirm);
    let sensitivityLabels: Array<{ labelId: string; name?: string }> = [];
    let audience: "org_wide" | "private" = "private";
    if (record.targetKind === "drive.file") {
      const checked = await lookupSensitivityLabels(record.workspaceId, record.targetId);
      // Fail closed: do not capture learning content if sensitivity labels could not be verified.
      if (checked.lookupFailed) return;
      sensitivityLabels = checked.labels;
      const gov = options.learningGovernance?.();
      if (gov?.isFileOrgWide) {
        const isOrgWide = await gov.isFileOrgWide(record.workspaceId, record.targetId).catch(() => false);
        audience = isOrgWide ? "org_wide" : "private";
      }
    }
    const signalContext: ExecutionContext = context.actor.kind === "person"
      ? context
      : {
        ...context,
        actor: { id: record.ownerUserId, name: record.ownerUserId, kind: "person" },
      };
    await learningCapture.recordAiOutcome(signalContext, {
      app: record.worktreeId ? "office" : "copilot",
      outcome,
      ...(provenance.modelId ? { modelId: provenance.modelId } : {}),
      ...(provenance.provider ? { provider: provenance.provider } : {}),
      audience,
      capabilityIds: [capabilityId],
      objectTypes: [
        record.targetKind,
        `decision_label:${decisionLabel.kind}`,
        `decision_weight:${decisionLabel.weight}`,
        ...(decisionLabel.sampledForReview ? ["sampled_for_review"] : []),
      ],
      sourceResourceType: record.targetKind,
      sourceResourceId: record.targetId,
      sensitivityLabels,
      content: {
        prompt: record.summary,
        ...(draftContent !== undefined ? { draft: typeof draftContent === "string" ? draftContent : JSON.stringify(draftContent) } : {}),
        ...(editedContent !== undefined ? { edited: typeof editedContent === "string" ? editedContent : JSON.stringify(editedContent) } : {}),
      },
    }).catch(() => undefined);
  }

  const port: PendingChangesPort = {
    async upsertWorktreeChange(context, input) {
      const store = requireStore();
      const at = now();
      const existing = await store.getPendingChangeByWorktree(context.workspace, input.worktreeId);
      const facts = computeDocumentFacts(input.fileKind, input.beforeSnapshot, input.afterSnapshot);
      const thresholds = await thresholdsFor(context.workspace, input.ownerUserId);
      const { labels: sensitivityLabels, lookupFailed } = await lookupSensitivityLabels(context.workspace, input.fileId);
      const provenance = attachModelSource(context, input.provenance, { modelId: input.modelId, provider: input.provider });
      const gate = applyFailClosedGate(
        evaluateDetailReviewGate({
          facts,
          provenance,
          sensitivityLabels,
          thresholds,
        }),
        lookupFailed,
      );
      const priority = capPriorityForProvenance(input.priority ?? "P1", provenance);
      const shownSnapshot: PendingChangeShownSnapshot = {
        summary: input.summary,
        computedFacts: facts,
        provenance,
        requiresDetailReview: gate.requiresDetailReview,
        requireDetailReasons: gate.reasons,
        canUndo: true,
        ...(sensitivityLabels.length ? { sensitivityLabels: sensitivityLabels.map((l) => l.name ?? l.labelId) } : {}),
        targetLabel: input.fileName,
        capturedAt: at,
        knownAt: at,
      };
      const fingerprint = contentDigest({
        worktreeId: input.worktreeId,
        fileId: input.fileId,
        facts,
        provenance,
        storageBytes: input.storageBytes,
      });
      // Whenever the draft content changes (new fingerprint), reset detailOpenedAt so the person reviews the new revision.
      const fingerprintChanged = existing && existing.fingerprint !== fingerprint;
      const record: PendingChangeRecord = {
        id: existing?.id ?? randomUUID(),
        workspaceId: context.workspace,
        ownerUserId: input.ownerUserId,
        worktreeId: input.worktreeId,
        targetKind: "drive.file",
        targetId: input.fileId,
        targetLabel: input.fileName,
        summary: input.summary,
        priority,
        computedFactsJson: JSON.stringify(facts),
        provenanceJson: JSON.stringify(provenance),
        requiresDetailReview: gate.requiresDetailReview,
        requireDetailReasonsJson: JSON.stringify(gate.reasons),
        ...(!fingerprintChanged && existing?.detailOpenedAt !== undefined ? { detailOpenedAt: existing.detailOpenedAt } : {}),
        ...(!fingerprintChanged && existing?.comparisonOpenedAt !== undefined ? { comparisonOpenedAt: existing.comparisonOpenedAt } : {}),
        canUndo: true,
        status: "pending",
        shownSnapshotJson: JSON.stringify(shownSnapshot),
        fingerprint,
        storageBytes: input.storageBytes,
        ...(existing?.lastSyncedAt !== undefined ? { lastSyncedAt: existing.lastSyncedAt } : {}),
        ...(existing?.remindedAt !== undefined ? { remindedAt: existing.remindedAt } : {}),
        ...(existing?.changesRequestedNote ? { changesRequestedNote: existing.changesRequestedNote } : {}),
        changesRequestedCount: existing?.changesRequestedCount ?? 0,
        editedBeforeConfirm: Boolean(input.editedBeforeConfirm || existing?.editedBeforeConfirm),
        ...(input.conflictMessage ? { conflictMessage: input.conflictMessage } : {}),
        knownAt: at,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      };
      await store.savePendingChange(record);
      if (!existing || fingerprintChanged) {
        await notifyPendingChangeAttention(context, record, facts, provenance);
      }
      await events?.publish(context, existing ? "copilot.pendingchange.updated" : "copilot.pendingchange.created", existing
        ? { id: record.id, status: record.status, reason: "draft_updated" }
        : {
          id: record.id,
          worktreeId: record.worktreeId,
          targetKind: record.targetKind,
          targetId: record.targetId,
          priority: record.priority,
          requiresDetailReview: record.requiresDetailReview,
          outsideOrg: provenance.outsideOrg,
        }, { subject: record.id }).catch(() => undefined);
      // Z.2 / BP73: Register pending change as a structured decision of type `accept_agent_change`.
      await options.decisionSources?.()?.propose(context, {
        sourceKind: "pending_change",
        sourceModule: "copilot",
        sourceRef: { workspace: record.workspaceId, type: PENDING_DECISION_REF_TYPE, id: record.id },
        sourcePath: "structured",
        question: record.summary || `Accept agent change on ${record.targetLabel ?? record.targetId}`,
        typeId: "accept_agent_change",
        typeSlug: "accept_agent_change",
        ownerId: record.ownerUserId,
        deciderIds: [record.ownerUserId],
        fields: {
          pendingChangeId: record.id,
          worktreeId: record.worktreeId,
          targetKind: record.targetKind,
          targetId: record.targetId,
          targetLabel: record.targetLabel,
          priority: record.priority,
        },
      }).catch(() => undefined);
      return enrichView(record);
    },

    async markWorktreeEditedByPerson(workspaceId, worktreeId) {
      if (!repository) return;
      const existing = await repository.getPendingChangeByWorktree(workspaceId, worktreeId);
      if (!existing || existing.editedBeforeConfirm) return;
      await repository.savePendingChange({ ...existing, editedBeforeConfirm: true, updatedAt: now() });
    },

    async syncWorktreeStatus(workspaceId, worktreeId, patch) {
      if (!repository) return;
      const existing = await repository.getPendingChangeByWorktree(workspaceId, worktreeId);
      if (!existing) return;
      const next: PendingChangeRecord = {
        ...existing,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.storageBytes !== undefined ? { storageBytes: patch.storageBytes } : {}),
        ...(patch.lastSyncedAt !== undefined ? { lastSyncedAt: patch.lastSyncedAt } : {}),
        ...(patch.remindedAt !== undefined ? { remindedAt: patch.remindedAt } : {}),
        ...(patch.discardedAt !== undefined ? { discardedAt: patch.discardedAt } : {}),
        ...(patch.confirmedAt !== undefined ? { confirmedAt: patch.confirmedAt } : {}),
        ...(patch.decisionLabel ? { decisionLabelJson: JSON.stringify(patch.decisionLabel) } : {}),
        updatedAt: now(),
      };
      if (patch.conflictMessage === null) delete next.conflictMessage;
      else if (patch.conflictMessage !== undefined) next.conflictMessage = patch.conflictMessage;
      await repository.savePendingChange(next);
    },

    async assertWorktreeMergeAllowed(context, worktreeId) {
      if (!repository) return;
      const pending = await repository.getPendingChangeByWorktree(context.workspace, worktreeId);
      if (pending && pending.requiresDetailReview && pending.detailOpenedAt === undefined) {
        const reasons = JSON.parse(pending.requireDetailReasonsJson) as string[];
        throw new WorkspaceError("conflict", "Open details before confirming this change.", {
          detail: { requiresDetailReview: true, reasons },
        });
      }
    },

    async recordDirectWorktreeMerge(context, input) {
      if (!repository) return;
      const existing = await repository.getPendingChangeByWorktree(context.workspace, input.worktreeId);
      if (!existing || (existing.status !== "pending" && existing.status !== "changes_requested")) return;
      const at = now();
      const decisionLabel = computeConfirmDecisionLabel(existing, at, {
        fromCard: existing.detailOpenedAt === undefined,
      });
      const undoPayloadJson = input.beforeSnapshot !== undefined
        ? JSON.stringify({
          fileId: input.fileId,
          fileKind: input.fileKind,
          beforeSnapshot: input.beforeSnapshot,
          afterRevision: input.revision,
        })
        : existing.undoPayloadJson;
      const confirmed: PendingChangeRecord = {
        ...existing,
        status: "confirmed",
        confirmedAt: at,
        decisionLabelJson: JSON.stringify(decisionLabel),
        ...(undoPayloadJson ? { undoPayloadJson } : {}),
        conflictMessage: undefined,
        updatedAt: at,
      };
      await repository.savePendingChange(confirmed);
      await writePendingAudit(context, "office.worktree.merge", confirmed, decisionLabel);
      await emitLearningSignal(context, confirmed, decisionLabel, input.afterSnapshot);
      await notifySampledReviewAttention(context, confirmed, decisionLabel);
      await events?.publish(context, "copilot.pendingchange.confirmed", {
        id: confirmed.id,
        ...(confirmed.worktreeId ? { worktreeId: confirmed.worktreeId } : {}),
        targetKind: confirmed.targetKind,
        targetId: confirmed.targetId,
        decisionLabelKind: decisionLabel.kind,
        decisionLabelWeight: decisionLabel.weight,
      }, { subject: confirmed.id }).catch(() => undefined);
      if (confirmed.targetKind !== "projects.decision") {
        await options.decisionSources?.()?.syncResolution(context, {
          sourceKind: "pending_change",
          sourceRef: { workspace: confirmed.workspaceId, type: PENDING_DECISION_REF_TYPE, id: confirmed.id },
          state: "decided",
          chosenOptionId: "Approve",
          decidedBy: context.actor.id,
          decidedByKind: "person",
          rationale: `Agent change accepted (N.6 label: ${decisionLabel.kind}, weight: ${decisionLabel.weight}).`,
          gradedOutcome: "completed_in_business_terms",
        }).catch(() => undefined);
      }
    },

    async recordDirectWorktreeDiscard(context, worktreeId) {
      if (!repository) return;
      const existing = await repository.getPendingChangeByWorktree(context.workspace, worktreeId);
      if (!existing || (existing.status !== "pending" && existing.status !== "changes_requested")) return;
      const at = now();
      const decisionLabel: PendingChangeDecisionLabel = {
        kind: "negative",
        weight: "high",
        detailOpened: existing.detailOpenedAt !== undefined,
        comparisonOpened: existing.comparisonOpenedAt !== undefined,
        changesRequestedCount: existing.changesRequestedCount,
        recordedAt: at,
        knownAt: existing.knownAt ?? existing.createdAt,
      };
      const discarded: PendingChangeRecord = {
        ...existing,
        status: "discarded",
        discardedAt: at,
        decisionLabelJson: JSON.stringify(decisionLabel),
        updatedAt: at,
      };
      await repository.savePendingChange(discarded);
      await writePendingAudit(context, "office.worktree.discard", discarded, decisionLabel);
      await emitLearningSignal(context, discarded, decisionLabel);
      await events?.publish(context, "copilot.pendingchange.discarded", {
        id: discarded.id,
        status: "discarded",
        targetKind: discarded.targetKind,
        targetId: discarded.targetId,
      }, { subject: discarded.id }).catch(() => undefined);
      if (discarded.targetKind !== "projects.decision") {
        await options.decisionSources?.()?.syncResolution(context, {
          sourceKind: "pending_change",
          sourceRef: { workspace: discarded.workspaceId, type: PENDING_DECISION_REF_TYPE, id: discarded.id },
          state: "decided",
          chosenOptionId: "Decline",
          decidedBy: context.actor.id,
          decidedByKind: "person",
          rationale: `Agent change discarded (N.6 label: ${decisionLabel.kind}, weight: ${decisionLabel.weight}).`,
          gradedOutcome: "completed_in_business_terms",
        }).catch(() => undefined);
      }
    },

    async recordWorktreeExpired(context, worktreeId, at) {
      if (!repository) return;
      const existing = await repository.getPendingChangeByWorktree(context.workspace, worktreeId);
      if (!existing || (existing.status !== "pending" && existing.status !== "changes_requested")) return;
      const label: PendingChangeDecisionLabel = { kind: "expired", weight: "low", recordedAt: at, knownAt: existing.knownAt ?? existing.createdAt };
      const expired: PendingChangeRecord = {
        ...existing,
        status: "expired",
        discardedAt: at,
        decisionLabelJson: JSON.stringify(label),
        updatedAt: at,
      };
      await repository.savePendingChange(expired);
      await writePendingAudit(context, "office.worktree.stalediscarded", expired, label);
      await emitLearningSignal(context, expired, label);
      await notifications?.recordAttentionReaction?.(expired.workspaceId, expired.ownerUserId, "copilot.pending_change", "ignore").catch(() => undefined);
      await events?.publish(context, "copilot.pendingchange.discarded", {
        id: expired.id,
        status: "expired",
        targetKind: expired.targetKind,
        targetId: expired.targetId,
      }, { subject: expired.id }).catch(() => undefined);
    },

    async markWorktreeDetailOpened(context, worktreeId, comparisonOpened = false) {
      if (!repository) return;
      if (agentCall(context) || Boolean(context.flowStep) || context.channel === "automation" || context.actor.kind !== "person") return;
      const existing = await repository.getPendingChangeByWorktree(context.workspace, worktreeId);
      if (!existing) return;
      const needsDetail = existing.detailOpenedAt === undefined;
      const needsComparison = comparisonOpened && existing.comparisonOpenedAt === undefined;
      if (!needsDetail && !needsComparison) return;
      const at = now();
      await repository.savePendingChange({
        ...existing,
        detailOpenedAt: existing.detailOpenedAt ?? at,
        ...(comparisonOpened ? { comparisonOpenedAt: existing.comparisonOpenedAt ?? at } : {}),
        updatedAt: at,
      });
    },

    async markRequestDetailOpened(context, requestId, opts) {
      if (!repository) return;
      if (agentCall(context) || Boolean(context.flowStep) || context.channel === "automation" || context.actor.kind !== "person") return;
      const existing = await repository.getPendingChangeByRequest(context.workspace, requestId);
      if (!existing || (!opts?.verifiedDecider && existing.ownerUserId !== context.actor.id) || existing.detailOpenedAt !== undefined) return;
      const at = now();
      await repository.savePendingChange({
        ...existing,
        detailOpenedAt: at,
        updatedAt: at,
      });
    },

    async recordDirectSecretaryEdit(input) {
      const store = requireStore();
      const record = { ...input, id: randomUUID(), createdAt: now() };
      await store.saveDirectSecretaryEdit(record);
      return directSecretaryEditViewFromRecord(record);
    },

    async checkContentSource(context, source) {
      const store = requireStore();
      const contentHash = contentDigest(source.text);
      const existing = await store.getInjectionFlagBySource(context.workspace, source.sourceKind, source.sourceId);
      if (existing) {
        if (existing.status === "flagged") {
          return { allowed: false, flag: promptInjectionFlagViewFromRecord(existing) };
        }
        // A cleared flag only covers the exact reviewed content digest; modified content is re-scanned.
        if (existing.contentHash && existing.contentHash === contentHash) {
          return { allowed: true, flag: promptInjectionFlagViewFromRecord(existing) };
        }
        const rescan = scanPromptInjection(source.text);
        if (!rescan.flagged) {
          return { allowed: true, flag: promptInjectionFlagViewFromRecord(existing) };
        }
        const reflagged: PromptInjectionFlagRecord = {
          id: existing.id,
          workspaceId: existing.workspaceId,
          sourceKind: existing.sourceKind,
          sourceId: existing.sourceId,
          outsideOrg: source.outsideOrg,
          matchedRulesJson: JSON.stringify(rescan.matchedRules),
          excerptRedacted: rescan.excerptRedacted,
          contentHash,
          status: "flagged",
          flaggedAt: now(),
        };
        await store.saveInjectionFlag(reflagged);
        await writeInjectionAudit(context, "copilot.injection.flag", "forbidden", reflagged, "flagged");
        await events?.publish(context, "copilot.injection.flagged", {
          id: reflagged.id,
          sourceKind: reflagged.sourceKind,
          sourceId: reflagged.sourceId,
          outsideOrg: reflagged.outsideOrg,
          matchedRules: rescan.matchedRules,
        }, { subject: reflagged.id }).catch(() => undefined);
        return { allowed: false, flag: promptInjectionFlagViewFromRecord(reflagged) };
      }
      const scan = scanPromptInjection(source.text);
      if (!scan.flagged) return { allowed: true };
      const flagRecord: PromptInjectionFlagRecord = {
        id: randomUUID(),
        workspaceId: context.workspace,
        sourceKind: source.sourceKind,
        sourceId: source.sourceId,
        outsideOrg: source.outsideOrg,
        matchedRulesJson: JSON.stringify(scan.matchedRules),
        excerptRedacted: scan.excerptRedacted,
        contentHash,
        status: "flagged",
        flaggedAt: now(),
      };
      await store.saveInjectionFlag(flagRecord);
      await writeInjectionAudit(context, "copilot.injection.flag", "forbidden", flagRecord, "flagged");
      await events?.publish(context, "copilot.injection.flagged", {
        id: flagRecord.id,
        sourceKind: flagRecord.sourceKind,
        sourceId: flagRecord.sourceId,
        outsideOrg: flagRecord.outsideOrg,
        matchedRules: scan.matchedRules,
      }, { subject: flagRecord.id }).catch(() => undefined);
      return { allowed: false, flag: promptInjectionFlagViewFromRecord(flagRecord) };
    },

    async createContentTriggeredProposal(context, input) {
      const store = requireStore();
      const checked = await port.checkContentSource(context, {
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        text: input.sourceText,
        outsideOrg: input.outsideOrg,
        sourceLabel: input.sourceLabel,
      });
      if (!checked.allowed && checked.flag) {
        return { blocked: true, flag: checked.flag };
      }

      const at = now();
      const provenance = attachModelSource(context, {
        triggerKind: "content",
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
        outsideOrg: input.outsideOrg,
        suggestedByContent: true,
      }, { modelId: input.modelId, provider: input.provider });
      const organizationDomains = await orgDomainsFor(context.workspace);
      const facts = computeRequestFacts({
        capability: input.capability,
        effect: input.effect,
        shown: input.shown,
        input: input.actionInput,
        organizationDomains,
      });
      const thresholds = await thresholdsFor(context.workspace, input.ownerUserId);
      const checkedLabels = input.targetKind === "drive.file"
        ? await lookupSensitivityLabels(context.workspace, input.targetId)
        : { labels: [], lookupFailed: false };
      const sensitivityLabels = checkedLabels.labels;
      const gate = applyFailClosedGate(
        evaluateDetailReviewGate({
          facts,
          provenance,
          sensitivityLabels,
          thresholds,
        }),
        checkedLabels.lookupFailed,
      );
      // Outside content NEVER raises a P0 (strictly capped at P2 or lower).
      const priority = capPriorityForProvenance(input.priority, provenance);
      const canUndo = !facts.irreversible;
      const shownSnapshot: PendingChangeShownSnapshot = {
        summary: input.summary,
        computedFacts: facts,
        provenance,
        requiresDetailReview: gate.requiresDetailReview,
        requireDetailReasons: gate.reasons,
        canUndo,
        ...(sensitivityLabels.length ? { sensitivityLabels: sensitivityLabels.map((l) => l.name ?? l.labelId) } : {}),
        ...(input.targetLabel ? { targetLabel: input.targetLabel } : {}),
        capturedAt: at,
      };

      // Decision 0042 safety floor: external actions triggered by outside content also create a real AP3 confirmation request when Requests is available.
      let requestId = input.requestId;
      if (!requestId && requests && (facts.reachesExternal || facts.outsideOrg || input.effect === "external")) {
        const req = await requests.ask(context, {
          kind: "confirmation",
          key: `content-proposal:${input.ownerUserId}:${input.sourceKind}:${input.sourceId}:${input.capability}:${input.targetId}`,
          route: [[{ kind: "person", id: input.ownerUserId }]],
          capability: input.capability,
          description: input.summary,
          resource: { type: input.targetKind, id: input.targetId, ...(input.targetLabel ? { name: input.targetLabel } : {}) },
          ...(input.shown ? { shown: input.shown as Record<string, never> } : {}),
          payload: { suggestedByContent: true, outsideOrg: input.outsideOrg, skipPendingBridge: true },
          input: input.actionInput,
          ...(input.actionInput ? { reviewInput: input.actionInput } : {}),
          rule: { key: "copilot.agentExternalActions", level: "safety_floor" },
          message: "Suggested by external content — review details before confirming.",
        }).catch(() => undefined);
        if (req) requestId = req.id;
      }

      const fingerprint = contentDigest({
        requestId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        capability: input.capability,
        facts,
        provenance,
      });
      const record: PendingChangeRecord = {
        id: randomUUID(),
        workspaceId: context.workspace,
        ownerUserId: input.ownerUserId,
        ...(requestId ? { requestId } : {}),
        targetKind: input.targetKind,
        targetId: input.targetId,
        ...(input.targetLabel ? { targetLabel: input.targetLabel } : {}),
        summary: input.summary,
        priority,
        computedFactsJson: JSON.stringify(facts),
        provenanceJson: JSON.stringify(provenance),
        requiresDetailReview: gate.requiresDetailReview,
        requireDetailReasonsJson: JSON.stringify(gate.reasons),
        canUndo,
        status: "pending",
        shownSnapshotJson: JSON.stringify(shownSnapshot),
        fingerprint,
        storageBytes: 0,
        changesRequestedCount: 0,
        editedBeforeConfirm: false,
        knownAt: at,
        createdAt: at,
        updatedAt: at,
      };
      await store.savePendingChange(record);
      await notifyPendingChangeAttention(context, record, facts, provenance);
      await events?.publish(context, "copilot.pendingchange.created", {
        id: record.id,
        ...(record.requestId ? { requestId: record.requestId } : {}),
        targetKind: record.targetKind,
        targetId: record.targetId,
        priority: record.priority,
        requiresDetailReview: record.requiresDetailReview,
        outsideOrg: provenance.outsideOrg,
      }, { subject: record.id }).catch(() => undefined);
      // Z.2 / BP73: Register non-document pending change as a structured decision of type `accept_agent_change`.
      await options.decisionSources?.()?.propose(context, {
        sourceKind: "pending_change",
        sourceModule: "copilot",
        sourceRef: { workspace: record.workspaceId, type: PENDING_DECISION_REF_TYPE, id: record.id },
        sourcePath: "structured",
        question: record.summary || `Accept agent action on ${record.targetLabel ?? record.targetId}`,
        typeId: "accept_agent_change",
        typeSlug: "accept_agent_change",
        ownerId: record.ownerUserId,
        deciderIds: [record.ownerUserId],
        fields: {
          pendingChangeId: record.id,
          requestId: record.requestId,
          targetKind: record.targetKind,
          targetId: record.targetId,
          targetLabel: record.targetLabel,
          priority: record.priority,
        },
      }).catch(() => undefined);
      return { blocked: false, pendingChange: await enrichView(record) };
    },

    async createDecisionPendingChange(context, input) {
      if (!repository) {
        throw new WorkspaceError("unavailable", "Pending changes repository is not configured.");
      }
      const store = repository;
      const at = now();
      const isIrreversible = input.reversibility === "irreversible";
      const isCostly = input.reversibility === "costly_to_reverse";
      const requireDetailReasons: string[] = [];
      if (isIrreversible) requireDetailReasons.push("Decision is marked irreversible.");
      if (isCostly) requireDetailReasons.push("Decision is costly to reverse.");
      if (input.sensitivityLabelId) requireDetailReasons.push(`Decision carries sensitivity label '${input.sensitivityLabelId}'.`);
      const requiresDetailReview = requireDetailReasons.length > 0;
      const facts: PendingChangeComputedFacts = {
        kind: "request",
        capability: "projects.agent.decide",
        ...(input.amount !== undefined ? { amounts: [`${input.amount}${input.currency ? ` ${input.currency}` : ""}`] } : {}),
        reachesExternal: false,
        irreversible: isIrreversible,
        summaryLines: [
          `Proposed choice: ${input.optionTitle} (v${input.optionVersion})`,
          `Agent: ${input.agentId} under delegation ${input.delegationId}`,
          ...(input.rightsSummary ? [`Rights: ${input.rightsSummary}`] : []),
          ...(input.briefSummary ? [`Brief: ${input.briefSummary}`] : []),
          ...(input.rationale ? [`Rationale: ${input.rationale}`] : []),
        ],
      };
      const provenance: PendingChangeProvenance = {
        triggerKind: "person",
        sourceKind: "projects.agent_decision",
        sourceId: input.decisionId,
        sourceLabel: input.decisionQuestion,
        outsideOrg: false,
        suggestedByContent: false,
      };
      const priority: PendingChangePriority = input.priority ?? (isIrreversible ? "P0" : "P1");
      const summary = `Agent ${input.agentId} proposes deciding "${input.decisionQuestion}" -> "${input.optionTitle}"`;
      // Decision confirmations do not carry a pending-change undo payload (reopening uses projects.decision.reopen).
      const canUndo = false;
      const shownSnapshot: PendingChangeShownSnapshot = {
        summary,
        computedFacts: facts,
        provenance,
        requiresDetailReview,
        requireDetailReasons,
        canUndo,
        ...(input.sensitivityLabelId ? { sensitivityLabels: [input.sensitivityLabelId] } : {}),
        targetLabel: input.decisionQuestion,
        capturedAt: at,
      };
      const fingerprint = contentDigest({
        targetKind: "projects.decision",
        targetId: input.decisionId,
        optionId: input.optionId,
        optionVersion: input.optionVersion,
        agentId: input.agentId,
        delegationId: input.delegationId,
        matchedRuleIds: input.matchedRuleIds,
      });
      const record: PendingChangeRecord = {
        id: randomUUID(),
        workspaceId: context.workspace,
        ownerUserId: input.ownerUserId,
        targetKind: "projects.decision",
        targetId: input.decisionId,
        targetLabel: input.decisionQuestion,
        summary,
        priority,
        computedFactsJson: JSON.stringify(facts),
        provenanceJson: JSON.stringify(provenance),
        requiresDetailReview,
        requireDetailReasonsJson: JSON.stringify(requireDetailReasons),
        canUndo,
        status: "pending",
        shownSnapshotJson: JSON.stringify(shownSnapshot),
        fingerprint,
        storageBytes: 0,
        changesRequestedCount: 0,
        editedBeforeConfirm: false,
        knownAt: at,
        createdAt: at,
        updatedAt: at,
      };
      await store.savePendingChange(record);
      await notifyPendingChangeAttention(context, record, facts, provenance);
      await events?.publish(context, "copilot.pendingchange.created", {
        id: record.id,
        targetKind: record.targetKind,
        targetId: record.targetId,
        priority: record.priority,
        requiresDetailReview,
        outsideOrg: false,
      }, { subject: record.id }).catch(() => undefined);
      return enrichView(record);
    },

    async resolveDecisionPendingChange(context, pendingChangeId, resolution, note) {
      if (!repository) return undefined;
      const existing = await repository.getPendingChange(context.workspace, pendingChangeId);
      if (!existing) return undefined;
      const at = now();
      const decisionLabel: PendingChangeDecisionLabel =
        resolution === "confirmed"
          ? {
              kind: existing.requiresDetailReview ? "detail_confirm" : "card_confirm",
              weight: existing.requiresDetailReview ? "high" : "medium",
              detailOpened: true,
              recordedAt: at,
              changesRequestedCount: existing.changesRequestedCount,
              knownAt: existing.knownAt,
            }
          : {
              kind: "negative",
              weight: "high",
              detailOpened: existing.detailOpenedAt !== undefined,
              recordedAt: at,
              changesRequestedCount: existing.changesRequestedCount,
              knownAt: existing.knownAt,
            };
      const updated: PendingChangeRecord = {
        ...existing,
        status: resolution,
        ...(resolution === "confirmed" ? { confirmedAt: at, detailOpenedAt: existing.detailOpenedAt ?? at } : { discardedAt: at }),
        decisionLabelJson: JSON.stringify(decisionLabel),
        updatedAt: at,
      };
      await repository.savePendingChange(updated);
      await writePendingAudit(context, resolution === "confirmed" ? ids.confirm : ids.discard, updated, decisionLabel);
      await emitLearningSignal(context, updated, decisionLabel);
      if (resolution === "confirmed") {
        await events?.publish(
          context,
          "copilot.pendingchange.confirmed",
          {
            id: updated.id,
            targetKind: updated.targetKind,
            targetId: updated.targetId,
            decisionLabelKind: decisionLabel.kind,
            decisionLabelWeight: decisionLabel.weight,
          },
          { subject: updated.id },
        ).catch(() => undefined);
      } else {
        await events?.publish(
          context,
          "copilot.pendingchange.discarded",
          {
            id: updated.id,
            status: "discarded",
            targetKind: updated.targetKind,
            targetId: updated.targetId,
          },
          { subject: updated.id },
        ).catch(() => undefined);
      }
      return enrichView(updated);
    },
  };

  // Bridge AP3 confirmation requests created by agents/apps into unified Pending Changes automatically,
  // and enforce the mandatory detail-review gate even when approved directly via `workspace.request.decide`.
  if (requests && repository) {
    requests.registerBeforeDecide?.(async (req, _ctx, decision) => {
      if (decision !== "approve") return;
      const pending = await repository.getPendingChangeByRequest(req.workspace, req.id);
      if (pending && pending.requiresDetailReview && pending.detailOpenedAt === undefined) {
        const reasons = JSON.parse(pending.requireDetailReasonsJson) as string[];
        throw new WorkspaceError("conflict", "Open details before confirming this change.", {
          detail: { requiresDetailReview: true, reasons },
        });
      }
    });

    requests.registerOnRead?.(async (req, ctx) => {
      await port.markRequestDetailOpened?.(ctx, req.id, { verifiedDecider: true });
    });

    requests.listen(async (news) => {
      try {
        const req = news.request;
        if (req.kind !== "confirmation") return;
        const payloadObj = req.payload && typeof req.payload === "object" ? (req.payload as Record<string, unknown>) : undefined;
        const existing = await repository.getPendingChangeByRequest(req.workspace, req.id);
        const at = now();
        if (news.what === "asked" && !existing && payloadObj?.skipPendingBridge !== true) {
          const def = req.capability ? registry.definitions().find((d) => d.id === req.capability) : undefined;
          const organizationDomains = await orgDomainsFor(req.workspace);
          const facts = computeRequestFacts({
            capability: req.capability,
            effect: def?.effect,
            shown: req.shown as Record<string, unknown> | undefined,
            input: req.input as Record<string, unknown> | undefined,
            organizationDomains,
          });
          // Route bridged pending change to the actual decider (recipient), falling back to the asker.
          const ownerUserId = news.recipients[0] ?? req.asker.id;
          const outsideOrg = Boolean(payloadObj?.outsideOrg === true || (req.shown as Record<string, unknown> | undefined)?.outsideOrg === true);
          const suggestedByContent = Boolean(payloadObj?.suggestedByContent === true || (req.shown as Record<string, unknown> | undefined)?.suggestedByContent === true);
          const reqModelId = typeof payloadObj?.modelId === "string" ? payloadObj.modelId : undefined;
          const reqProvider = typeof payloadObj?.provider === "string" ? payloadObj.provider : undefined;
          const provenance: PendingChangeProvenance = {
            triggerKind: suggestedByContent ? "content" : (req.task ? "schedule" : "routine"),
            sourceKind: req.app ? "identity.app" : "workspace.request",
            sourceId: req.app?.client ?? req.id,
            sourceLabel: req.app?.name ?? req.asker.name,
            outsideOrg,
            suggestedByContent,
            ...(reqModelId ? { modelId: reqModelId } : {}),
            ...(reqProvider ? { provider: reqProvider } : {}),
          };
          const targetKind = req.resource?.type ?? "workspace.request";
          const targetId = req.resource?.id ?? req.id;
          const thresholds = await thresholdsFor(req.workspace, ownerUserId);
          const checkedLabels = targetKind === "drive.file"
            ? await lookupSensitivityLabels(req.workspace, targetId)
            : { labels: [], lookupFailed: false };
          const gate = applyFailClosedGate(
            evaluateDetailReviewGate({ facts, provenance, sensitivityLabels: checkedLabels.labels, thresholds }),
            checkedLabels.lookupFailed,
          );
          const priority = capPriorityForProvenance("P1", provenance);
          const canUndo = !facts.irreversible;
          const summary = req.description || req.capability || "Pending confirmation";
          const shownSnapshot: PendingChangeShownSnapshot = {
            summary,
            computedFacts: facts,
            provenance,
            requiresDetailReview: gate.requiresDetailReview,
            requireDetailReasons: gate.reasons,
            canUndo,
            ...(checkedLabels.labels.length ? { sensitivityLabels: checkedLabels.labels.map((l) => l.name ?? l.labelId) } : {}),
            ...(req.resource?.name ? { targetLabel: req.resource.name } : {}),
            capturedAt: at,
            knownAt: at,
          };
          const record: PendingChangeRecord = {
            id: randomUUID(),
            workspaceId: req.workspace,
            ownerUserId,
            requestId: req.id,
            targetKind,
            targetId,
            ...(req.resource?.name ? { targetLabel: req.resource.name } : {}),
            summary,
            priority,
            computedFactsJson: JSON.stringify(facts),
            provenanceJson: JSON.stringify(provenance),
            requiresDetailReview: gate.requiresDetailReview,
            requireDetailReasonsJson: JSON.stringify(gate.reasons),
            canUndo,
            status: "pending",
            shownSnapshotJson: JSON.stringify(shownSnapshot),
            fingerprint: req.fingerprint ?? contentDigest([req.id, shownSnapshot]),
            storageBytes: 0,
            changesRequestedCount: 0,
            editedBeforeConfirm: false,
            knownAt: at,
            createdAt: at,
            updatedAt: at,
          };
          await repository.savePendingChange(record);
        } else if (existing && (existing.status === "pending" || existing.status === "changes_requested")) {
          if ((news.what === "approved" || news.what === "declined") && inFlightRequestDecisions.has(req.id)) {
            return;
          }
          const actorCtx: ExecutionContext = {
            workspace: req.workspace,
            actor: req.decidedBy
              ? { kind: "person", id: req.decidedBy.id, name: req.decidedBy.name }
              : SYSTEM_ACTOR,
            scopes: ["read", "write"],
            channel: req.decidedBy ? "http" : "automation",
            requestId: randomUUID(),
          };
          if (news.what === "approved") {
            const decisionLabel = computeConfirmDecisionLabel(existing, at, {
              fromCard: existing.detailOpenedAt === undefined,
            });
            const confirmed: PendingChangeRecord = {
              ...existing,
              status: "confirmed",
              confirmedAt: at,
              decisionLabelJson: JSON.stringify(decisionLabel),
              conflictMessage: undefined,
              updatedAt: at,
            };
            await repository.savePendingChange(confirmed);
            await writePendingAudit(actorCtx, "workspace.request.decide", confirmed, decisionLabel);
            await emitLearningSignal(actorCtx, confirmed, decisionLabel);
            await notifySampledReviewAttention(actorCtx, confirmed, decisionLabel);
            await events?.publish(actorCtx, "copilot.pendingchange.confirmed", {
              id: confirmed.id,
              requestId: req.id,
              targetKind: confirmed.targetKind,
              targetId: confirmed.targetId,
              decisionLabelKind: decisionLabel.kind,
              decisionLabelWeight: decisionLabel.weight,
            }, { subject: confirmed.id }).catch(() => undefined);
          } else if (news.what === "declined" || news.what === "cancelled") {
            const label: PendingChangeDecisionLabel = {
              kind: "negative",
              weight: "high",
              detailOpened: existing.detailOpenedAt !== undefined,
              comparisonOpened: existing.comparisonOpenedAt !== undefined,
              changesRequestedCount: existing.changesRequestedCount,
              recordedAt: at,
              knownAt: existing.knownAt ?? existing.createdAt,
            };
            const discarded: PendingChangeRecord = {
              ...existing,
              status: "discarded",
              discardedAt: at,
              decisionLabelJson: JSON.stringify(label),
              updatedAt: at,
            };
            await repository.savePendingChange(discarded);
            await writePendingAudit(actorCtx, news.what === "declined" ? "workspace.request.decide" : "workspace.request.cancel", discarded, label);
            await emitLearningSignal(actorCtx, discarded, label);
            await events?.publish(actorCtx, "copilot.pendingchange.discarded", {
              id: discarded.id,
              status: "discarded",
              targetKind: discarded.targetKind,
              targetId: discarded.targetId,
            }, { subject: discarded.id }).catch(() => undefined);
          } else if (news.what === "lapsed") {
            const label: PendingChangeDecisionLabel = { kind: "expired", weight: "low", recordedAt: at, knownAt: existing.knownAt ?? existing.createdAt };
            const expired: PendingChangeRecord = {
              ...existing,
              status: "expired",
              discardedAt: at,
              decisionLabelJson: JSON.stringify(label),
              updatedAt: at,
            };
            await repository.savePendingChange(expired);
            const systemCtx: ExecutionContext = {
              workspace: req.workspace,
              actor: SYSTEM_ACTOR,
              scopes: ["read", "write"],
              channel: "automation",
              requestId: randomUUID(),
            };
            await writePendingAudit(systemCtx, "workspace.request.lapsed", expired, label);
            await emitLearningSignal(systemCtx, expired, label);
            await notifications?.recordAttentionReaction?.(expired.workspaceId, expired.ownerUserId, "copilot.pending_change", "ignore").catch(() => undefined);
            await events?.publish(systemCtx, "copilot.pendingchange.discarded", {
              id: expired.id,
              status: "expired",
              targetKind: expired.targetKind,
              targetId: expired.targetId,
            }, { subject: expired.id }).catch(() => undefined);
          }
        }
      } catch {
        // Best-effort bridge must never fail AP3 request persistence.
      }
    });
  }

  async function ownedPendingChange(context: ExecutionContext, id: string): Promise<PendingChangeRecord> {
    const store = requireStore();
    const record = await store.getPendingChange(context.workspace, id);
    if (!record || record.ownerUserId !== context.actor.id) {
      throw new WorkspaceError("not_found", "There is no such pending change of yours.");
    }
    return record;
  }

  const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
  const define = <Input>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
    availability?: Capability["availability"],
  ): Capability => ({
    definition,
    ...(availability ? { availability } : {}),
    run: (input, context) => run(input as Input, context),
  });

  const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 128, description: "Pending change identifier." };

  const capabilities: Capability[] = [
    define<{ statuses?: PendingChangeStatus[]; targetKind?: string; targetId?: string; includeDirectEdits?: boolean; limit?: number }>({
      ...base,
      id: ids.list,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PENDING_RESOURCE }],
      description: "Lists the caller's unified pending changes (Office worktrees and non-document agent confirmation requests) with deterministic server-computed facts, provenance, detail-review requirements, sibling worktree conflicts, and optional recent direct secretary edits available for one-step undo.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          statuses: { type: "array", items: { type: "string", enum: [...pendingChangeStatuses] }, description: "Optional status filter (defaults to pending and changes_requested)." },
          targetKind: { type: "string", description: "Optional target resource kind filter such as drive.file." },
          targetId: { type: "string", description: "Optional target resource identifier filter." },
          includeDirectEdits: { type: "boolean", description: "Include recent direct secretary document edits available for one-step undo." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of items to return (default 50)." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: { type: "array", items: pendingChangeViewSchema },
          directEdits: { type: "array", items: directSecretaryEditViewSchema },
        },
      },
    }, async (input, context) => {
      assertMemberCaller(context);
      const store = requireStore();
      const rows = await store.listPendingChanges(context.workspace, {
        ownerUserId: context.actor.id,
        statuses: input.statuses && input.statuses.length > 0 ? input.statuses : ["pending", "changes_requested"],
        ...(input.targetKind ? { targetKind: input.targetKind } : {}),
        ...(input.targetId ? { targetId: input.targetId } : {}),
        limit: input.limit ?? 50,
      });
      const items = await Promise.all(rows.map(enrichView));
      if (input.includeDirectEdits) {
        const edits = await store.listDirectSecretaryEdits(context.workspace, context.actor.id, {
          ...(input.targetId && (!input.targetKind || input.targetKind === "drive.file") ? { fileId: input.targetId } : {}),
          limit: input.limit ?? 50,
        });
        return { items, directEdits: edits.map(directSecretaryEditViewFromRecord) };
      }
      return { items };
    }, memberOnlyAvailability),

    define<{ id: string; includePreview?: boolean }>({
      ...base,
      id: ids.get,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PENDING_RESOURCE, target: "id" }],
      description: "Reads one unified pending change owned by the caller, including its server-computed facts, provenance, detail-review reasons, shown snapshot, decision label, sibling conflict state, and optional live document diff preview.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: idProp,
          includePreview: { type: "boolean", description: "When true for a document worktree, loads before and after snapshots for comparison." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["item"],
        properties: {
          item: pendingChangeViewSchema,
          preview: {
            type: "object",
            additionalProperties: false,
            required: ["status", "revision", "fileId", "fileKind"],
            properties: {
              status: { type: "string", enum: ["fits", "conflict", "merged"] },
              revision: { type: "integer" },
              fileId: { type: "string" },
              fileKind: { type: "string" },
              fileName: { type: "string" },
              message: { type: "string" },
              beforeSnapshot: {},
              afterSnapshot: {},
            },
          },
        },
      },
    }, async (input, context) => {
      assertMemberCaller(context);
      const record = await ownedPendingChange(context, input.id);
      const item = await enrichView(record);
      if (input.includePreview && record.worktreeId) {
        const preview = await options.worktrees?.()?.previewWorktree(context, record.worktreeId, true);
        if (preview) {
          return {
            item,
            preview: {
              status: preview.status,
              revision: preview.revision,
              fileId: preview.fileId,
              fileKind: preview.fileKind,
              ...(preview.fileName ? { fileName: preview.fileName } : {}),
              ...(preview.message ? { message: preview.message } : {}),
              ...(preview.beforeSnapshot !== undefined ? { beforeSnapshot: preview.beforeSnapshot } : {}),
              ...(preview.afterSnapshot !== undefined ? { afterSnapshot: preview.afterSnapshot } : {}),
            },
          };
        }
      }
      return { item };
    }, memberOnlyAvailability),

    define<{ id: string; comparisonOpened?: boolean }>({
      ...base,
      id: ids.markOpened,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: ["http", "mcp", "cli"],
      leftOut: humanOnlyLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "read", resource: PENDING_RESOURCE, target: "id" }],
      description: "Records that the signed-in person opened the details view (and optionally the side-by-side comparison) of a pending change before confirming it. Refused for agents, apps, and service accounts.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: idProp,
          comparisonOpened: { type: "boolean", description: "True when the person opened the side-by-side comparison view." },
        },
      },
      output: pendingChangeViewSchema,
    }, async (input, context) => {
      assertHumanPerson(context, "open details on a pending change");
      const store = requireStore();
      const record = await ownedPendingChange(context, input.id);
      const at = now();
      const updated: PendingChangeRecord = {
        ...record,
        detailOpenedAt: record.detailOpenedAt ?? at,
        ...(input.comparisonOpened ? { comparisonOpenedAt: record.comparisonOpenedAt ?? at } : {}),
        updatedAt: at,
      };
      await store.savePendingChange(updated);
      await events?.publish(context, "copilot.pendingchange.updated", {
        id: updated.id,
        status: updated.status,
        reason: input.comparisonOpened ? "comparison_opened" : "detail_opened",
      }, { subject: updated.id }).catch(() => undefined);
      return enrichView(updated);
    }, memberOnlyAvailability),

    define<{ id: string; fromCard?: boolean; expectedRevision?: number; editedSnapshot?: Record<string, unknown>; sampleForReview?: boolean }>({
      ...base,
      id: ids.confirm,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: ["http", "mcp", "cli"],
      leftOut: humanOnlyLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: PENDING_RESOURCE, target: "id" }],
      description: "Confirms a pending change owned by the signed-in person: merges its Office worktree cleanly (or surfaces merge conflicts for comparison) or approves its underlying confirmation request, enforces the mandatory high-impact detail-review gate, records the exact shown snapshot, fingerprint and training decision label in audit, and emits learning signals. Refused for every agent, app, or service account (AGP-052).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: idProp,
          fromCard: { type: "boolean", description: "True when confirmed directly from the compact pending-change card without opening details." },
          expectedRevision: { type: "integer", minimum: 0, description: "Optional main document revision expected for a worktree merge." },
          editedSnapshot: { type: "object", description: "Optional human-edited document snapshot applied to the draft before confirming, recording a highest-weight preference pair." },
          sampleForReview: { type: "boolean", description: "Optional override for sampled human review tagging on card-only confirmations." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["status", "item"],
        properties: {
          status: { type: "string", enum: ["confirmed", "conflict"] },
          item: pendingChangeViewSchema,
          revision: { type: "integer", minimum: 0 },
          conflictMessage: { type: "string" },
          siblingConflicts: { type: "array", items: { type: "string" } },
          decisionLabel: pendingChangeDecisionLabelSchema,
        },
      },
    }, async (input, context) => {
      // AGP-052 HARD INVARIANT: no agent, app, or service account may ever confirm its own pending change.
      assertHumanPerson(context, "confirm a pending change");
      const store = requireStore();
      let record = await ownedPendingChange(context, input.id);
      if (record.status !== "pending" && record.status !== "changes_requested") {
        throw new WorkspaceError("conflict", `This pending change is already ${record.status}.`);
      }

      // Mandatory detail-review gate (Part N.4 & N.5): high-impact or outside-content changes MUST open details first.
      if (record.requiresDetailReview && record.detailOpenedAt === undefined) {
        const reasons = JSON.parse(record.requireDetailReasonsJson) as string[];
        throw new WorkspaceError("conflict", "Open details before confirming this change.", {
          detail: { requiresDetailReview: true, reasons, fromCard: input.fromCard === true },
        });
      }

      const at = now();
      let draftBeforeHumanEdit: unknown;
      let finalEditedSnapshot: unknown;
      if (input.editedSnapshot && record.worktreeId) {
        const worktrees = options.worktrees?.();
        if (!worktrees) throw new WorkspaceError("not_configured", "Office worktrees are not configured on this server.");
        // An edited confirm writes the draft before the final merge guard. Reject a stale view before either write.
        const pre = await worktrees.previewWorktree(context, record.worktreeId, true);
        if (pre.status !== "fits" || (input.expectedRevision !== undefined && pre.revision !== input.expectedRevision)) {
          throw new WorkspaceError("conflict", "The document changed. Review the proposed merge again.");
        }
        draftBeforeHumanEdit = pre.afterSnapshot;
        const applied = await worktrees.applyDraftEdit(context, record.worktreeId, input.editedSnapshot);
        finalEditedSnapshot = applied.afterSnapshot;
        const prevShown = JSON.parse(record.shownSnapshotJson) as PendingChangeShownSnapshot;
        const nextShown: PendingChangeShownSnapshot = { ...prevShown, computedFacts: applied.facts, capturedAt: at };
        record = {
          ...record,
          editedBeforeConfirm: true,
          storageBytes: applied.storageBytes,
          computedFactsJson: JSON.stringify(applied.facts),
          shownSnapshotJson: JSON.stringify(nextShown),
          fingerprint: contentDigest({ worktreeId: record.worktreeId, facts: applied.facts, edited: true }),
          updatedAt: at,
        };
      }

      let revision: number | undefined;
      let siblingConflicts: string[] = [];
      let undoPayloadJson = record.undoPayloadJson;
      if (record.worktreeId) {
        const worktrees = options.worktrees?.();
        if (!worktrees) throw new WorkspaceError("not_configured", "Office worktrees are not configured on this server.");
        const merged = await worktrees.mergeWorktree(context, record.worktreeId, {
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        });
        if (merged.status === "conflict") {
          const conflicted: PendingChangeRecord = {
            ...record,
            conflictMessage: merged.message ?? "Merge conflict with the main document.",
            updatedAt: at,
          };
          await store.savePendingChange(conflicted);
          return {
            status: "conflict" as const,
            item: await enrichView(conflicted),
            conflictMessage: conflicted.conflictMessage,
          };
        }
        revision = merged.revision;
        siblingConflicts = merged.siblingConflicts ?? [];
        if (merged.beforeSnapshot !== undefined) {
          undoPayloadJson = JSON.stringify({
            fileId: merged.fileId,
            fileKind: merged.fileKind,
            beforeSnapshot: merged.beforeSnapshot,
            ...(merged.revision !== undefined ? { afterRevision: merged.revision } : {}),
          });
        }
        if (draftBeforeHumanEdit === undefined) draftBeforeHumanEdit = merged.afterSnapshot;
      } else if (record.requestId) {
        if (!requests) throw new WorkspaceError("not_configured", "Request confirmation service is not configured on this server.");
        inFlightRequestDecisions.add(record.requestId);
        try {
          await requests.decide(context, record.requestId, "approve");
        } finally {
          inFlightRequestDecisions.delete(record.requestId);
        }
      } else if (record.targetKind === "projects.decision") {
        const decisionReview = options.decisionAgentReview?.();
        if (!decisionReview) {
          throw new WorkspaceError("not_configured", "Decisions agent review service is not configured on this server.");
        }
        await decisionReview.reviewFromPendingChange(context, {
          decisionId: record.targetId,
          pendingChangeId: record.id,
          action: "confirm",
        });
      }

      // Determine training decision label (Part N.6).
      const decisionLabel = computeConfirmDecisionLabel(record, at, {
        fromCard: input.fromCard,
        sampleForReview: input.sampleForReview,
      });

      const confirmed: PendingChangeRecord = {
        ...record,
        status: "confirmed",
        confirmedAt: at,
        decisionLabelJson: JSON.stringify(decisionLabel),
        ...(undoPayloadJson ? { undoPayloadJson } : {}),
        conflictMessage: undefined,
        updatedAt: at,
      };
      await store.savePendingChange(confirmed);
      await writePendingAudit(context, ids.confirm, confirmed, decisionLabel);
      await emitLearningSignal(context, confirmed, decisionLabel, draftBeforeHumanEdit, finalEditedSnapshot);
      await notifySampledReviewAttention(context, confirmed, decisionLabel);
      await events?.publish(context, "copilot.pendingchange.confirmed", {
        id: confirmed.id,
        ...(confirmed.worktreeId ? { worktreeId: confirmed.worktreeId } : {}),
        ...(confirmed.requestId ? { requestId: confirmed.requestId } : {}),
        targetKind: confirmed.targetKind,
        targetId: confirmed.targetId,
        decisionLabelKind: decisionLabel.kind,
        decisionLabelWeight: decisionLabel.weight,
      }, { subject: confirmed.id }).catch(() => undefined);
      if (confirmed.targetKind !== "projects.decision") {
        await options.decisionSources?.()?.syncResolution(context, {
          sourceKind: "pending_change",
          sourceRef: { workspace: confirmed.workspaceId, type: PENDING_DECISION_REF_TYPE, id: confirmed.id },
          state: "decided",
          chosenOptionId: "Approve",
          decidedBy: context.actor.id,
          decidedByKind: "person",
          rationale: `Agent change accepted (N.6 label: ${decisionLabel.kind}, weight: ${decisionLabel.weight}).`,
          gradedOutcome: "completed_in_business_terms",
        }).catch(() => undefined);
      }

      return {
        status: "confirmed" as const,
        item: await enrichView(confirmed),
        ...(revision !== undefined ? { revision } : {}),
        ...(siblingConflicts.length ? { siblingConflicts } : {}),
        decisionLabel,
      };
    }, memberOnlyAvailability),

    define<{ id: string; note: string }>({
      ...base,
      id: ids.requestChanges,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: ["http", "mcp", "cli"],
      leftOut: humanOnlyLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PENDING_RESOURCE, target: "id" }],
      description: "Asks the agent for revisions on a pending change with a human revision note, reopening the same worktree so the agent updates it in place and re-submits without creating a second branch. Refused for agents, apps, and service accounts.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id", "note"],
        properties: {
          id: idProp,
          note: { type: "string", minLength: 1, maxLength: 2000, description: "Revision instructions sent back to the agent." },
        },
      },
      output: pendingChangeViewSchema,
    }, async (input, context) => {
      assertHumanPerson(context, "ask for changes on a pending change");
      const store = requireStore();
      const record = await ownedPendingChange(context, input.id);
      if (record.status !== "pending" && record.status !== "changes_requested") {
        throw new WorkspaceError("conflict", `This pending change is already ${record.status}.`);
      }
      const note = input.note.trim();
      if (!note) throw new WorkspaceError("invalid_input", "Provide a revision note explaining what to change.");
      if (record.worktreeId) {
        await options.worktrees?.()?.requestChangesWorktree(context, record.worktreeId, note);
      }
      const at = now();
      const updated: PendingChangeRecord = {
        ...record,
        status: "changes_requested",
        changesRequestedNote: note,
        changesRequestedCount: record.changesRequestedCount + 1,
        detailOpenedAt: undefined,
        comparisonOpenedAt: undefined,
        updatedAt: at,
      };
      await store.savePendingChange(updated);
      await writePendingAudit(context, ids.requestChanges, updated);
      await events?.publish(context, "copilot.pendingchange.changesrequested", {
        id: updated.id,
        ...(updated.worktreeId ? { worktreeId: updated.worktreeId } : {}),
        targetKind: updated.targetKind,
        targetId: updated.targetId,
        changesRequestedCount: updated.changesRequestedCount,
      }, { subject: updated.id }).catch(() => undefined);
      return enrichView(updated);
    }, memberOnlyAvailability),

    define<{ id: string; reason?: string }>({
      ...base,
      id: ids.discard,
      kind: "command",
      effect: "destructive",
      idempotent: false,
      audited: true,
      channels: ["http", "mcp", "cli"],
      leftOut: humanOnlyLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "decline", resource: PENDING_RESOURCE, target: "id" }],
      description: "Discards a pending change without applying it: discards the linked Office worktree or declines the underlying confirmation request, records a high-weight negative decision label in audit, and emits a rejection learning signal.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: idProp,
          reason: { type: "string", maxLength: 500, description: "Optional explanation for discarding this change." },
        },
      },
      output: pendingChangeViewSchema,
    }, async (input, context) => {
      assertHumanPerson(context, "discard a pending change");
      const store = requireStore();
      const record = await ownedPendingChange(context, input.id);
      if (record.status !== "pending" && record.status !== "changes_requested") {
        throw new WorkspaceError("conflict", `This pending change is already ${record.status}.`);
      }
      if (record.worktreeId) {
        const worktrees = options.worktrees?.();
        if (!worktrees) throw new WorkspaceError("not_configured", "Office worktrees are not configured on this server.");
        await worktrees.discardWorktree(context, record.worktreeId);
      } else if (record.requestId) {
        if (!requests) throw new WorkspaceError("not_configured", "Request confirmation service is not configured on this server.");
        inFlightRequestDecisions.add(record.requestId);
        try {
          await requests.decide(context, record.requestId, "decline", input.reason);
        } finally {
          inFlightRequestDecisions.delete(record.requestId);
        }
      } else if (record.targetKind === "projects.decision") {
        const decisionReview = options.decisionAgentReview?.();
        if (!decisionReview) {
          throw new WorkspaceError("not_configured", "Decisions agent review service is not configured on this server.");
        }
        await decisionReview.reviewFromPendingChange(context, {
          decisionId: record.targetId,
          pendingChangeId: record.id,
          action: "decline",
          ...(input.reason ? { note: input.reason } : {}),
        });
      }
      const at = now();
      const decisionLabel: PendingChangeDecisionLabel = {
        kind: "negative",
        weight: "high",
        detailOpened: record.detailOpenedAt !== undefined,
        comparisonOpened: record.comparisonOpenedAt !== undefined,
        changesRequestedCount: record.changesRequestedCount,
        recordedAt: at,
        knownAt: record.knownAt ?? record.createdAt,
      };
      const discarded: PendingChangeRecord = {
        ...record,
        status: "discarded",
        discardedAt: at,
        decisionLabelJson: JSON.stringify(decisionLabel),
        updatedAt: at,
      };
      await store.savePendingChange(discarded);
      await writePendingAudit(context, ids.discard, discarded, decisionLabel);
      await emitLearningSignal(context, discarded, decisionLabel);
      await events?.publish(context, "copilot.pendingchange.discarded", {
        id: discarded.id,
        status: "discarded",
        targetKind: discarded.targetKind,
        targetId: discarded.targetId,
      }, { subject: discarded.id }).catch(() => undefined);
      if (discarded.targetKind !== "projects.decision") {
        await options.decisionSources?.()?.syncResolution(context, {
          sourceKind: "pending_change",
          sourceRef: { workspace: discarded.workspaceId, type: PENDING_DECISION_REF_TYPE, id: discarded.id },
          state: "decided",
          chosenOptionId: "Decline",
          decidedBy: context.actor.id,
          decidedByKind: "person",
          rationale: `Agent change discarded (N.6 label: ${decisionLabel.kind}, weight: ${decisionLabel.weight}).`,
          gradedOutcome: "completed_in_business_terms",
        }).catch(() => undefined);
      }
      return enrichView(discarded);
    }, memberOnlyAvailability),

    define<{ id: string; kind?: "pending_change" | "direct_edit" }>({
      ...base,
      id: ids.undo,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: ["http", "mcp", "cli"],
      leftOut: humanOnlyLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "undo", resource: PENDING_RESOURCE, target: "id" }],
      description: "Undoes a reversible confirmed pending change or a direct secretary document edit in one step, restoring the document's prior snapshot onto main. Refuses with 409 for irreversible external acts such as sent mail or external webhook posts.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: idProp,
          kind: { type: "string", enum: ["pending_change", "direct_edit"], description: "Optional hint selecting whether id refers to a confirmed pending change or a direct secretary edit." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "targetId", "undoneAt"],
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["pending_change", "direct_edit"] },
          targetId: { type: "string" },
          revision: { type: "integer", minimum: 0 },
          undoneAt: { type: "number" },
        },
      },
    }, async (input, context) => {
      assertHumanPerson(context, "undo a change");
      const store = requireStore();
      const worktrees = options.worktrees?.();
      const at = now();

      // Try direct secretary edit when kind === "direct_edit" or id matches one.
      if (input.kind !== "pending_change") {
        const direct = await store.getDirectSecretaryEdit(context.workspace, input.id);
        if (direct && direct.userId === context.actor.id) {
          if (direct.undoneAt !== undefined) {
            throw new WorkspaceError("conflict", "This direct secretary edit has already been undone.");
          }
          if (!worktrees) throw new WorkspaceError("not_configured", "Office snapshot restoration is not configured on this server.");
          const beforeSnapshot = JSON.parse(direct.beforeSnapshotJson) as unknown;
          const restored = await worktrees.restoreFileSnapshot(context, direct.fileId, beforeSnapshot, ids.undo, {
            expectedCurrentRevision: direct.afterRevision,
          });
          await store.markDirectSecretaryEditUndone(context.workspace, direct.id, at);
          await events?.publish(context, "copilot.pendingchange.undone", {
            id: direct.id,
            kind: "direct_edit",
            targetId: direct.fileId,
            revision: restored.revision,
          }, { subject: direct.fileId }).catch(() => undefined);
          return { id: direct.id, kind: "direct_edit" as const, targetId: direct.fileId, revision: restored.revision, undoneAt: at };
        }
        if (input.kind === "direct_edit") {
          throw new WorkspaceError("not_found", "There is no such direct secretary edit of yours.");
        }
      }

      const record = await ownedPendingChange(context, input.id);
      if (record.status !== "confirmed") {
        throw new WorkspaceError("conflict", `Only a confirmed change can be undone; this item is ${record.status}.`);
      }
      if (!record.canUndo) {
        throw new WorkspaceError("conflict", "This action reaches outside the workspace and cannot be undone.");
      }
      if (record.undoneAt !== undefined) {
        throw new WorkspaceError("conflict", "This confirmed change has already been undone.");
      }
      if (!record.undoPayloadJson || !worktrees) {
        throw new WorkspaceError("conflict", "No reversible snapshot is recorded for this change; it cannot be undone.");
      }
      const payload = JSON.parse(record.undoPayloadJson) as { fileId: string; beforeSnapshot: unknown; afterRevision?: number };
      const restored = await worktrees.restoreFileSnapshot(
        context,
        payload.fileId,
        payload.beforeSnapshot,
        ids.undo,
        payload.afterRevision !== undefined ? { expectedCurrentRevision: payload.afterRevision } : undefined,
      );
      const updated: PendingChangeRecord = { ...record, undoneAt: at, updatedAt: at };
      await store.savePendingChange(updated);
      await writePendingAudit(context, ids.undo, updated);
      await events?.publish(context, "copilot.pendingchange.undone", {
        id: updated.id,
        kind: "pending_change",
        targetId: updated.targetId,
        revision: restored.revision,
      }, { subject: updated.id }).catch(() => undefined);
      return { id: updated.id, kind: "pending_change" as const, targetId: updated.targetId, revision: restored.revision, undoneAt: at };
    }, memberOnlyAvailability),

    define<{ status?: "flagged" | "cleared" }>({
      ...base,
      id: ids.injectionList,
      kind: "query",
      effect: "none",
      idempotent: true,
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: INJECTION_RESOURCE }],
      description: "Lists content sources flagged by the ingestion-time prompt-injection detector (hidden HTML/CSS, Unicode bidi/zero-width spoofing, or explicit assistant override directives) along with their redacted excerpts and clearance status. For organization administrators.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "string", enum: [...promptInjectionFlagStatuses], description: "Optional filter for flagged or cleared entries." },
        },
      },
      output: { type: "array", items: promptInjectionFlagViewSchema },
    }, async (input, context) => {
      const store = requireStore();
      const rows = await store.listInjectionFlags(context.workspace, input.status);
      return rows.map(promptInjectionFlagViewFromRecord);
    }),

    define<{ id: string; reason: string }>({
      ...base,
      id: ids.injectionClear,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: INJECTION_RESOURCE, target: "id" }],
      description: "Marks a prompt-injection flag as reviewed and cleared by a signed-in human administrator with an audited reason, allowing future proposals from that source to proceed through normal pending-change rules. Refused for agents and service accounts.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id", "reason"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "Prompt-injection flag identifier." },
          reason: { type: "string", minLength: 1, maxLength: 1000, description: "Human administrator justification for clearing the flag." },
        },
      },
      output: promptInjectionFlagViewSchema,
    }, async (input, context) => {
      assertHumanPerson(context, "clear a prompt-injection flag");
      const store = requireStore();
      const existing = await store.getInjectionFlag(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "There is no prompt-injection flag with that id.");
      const reason = input.reason.trim();
      if (!reason) throw new WorkspaceError("invalid_input", "Provide a reason for clearing this prompt-injection flag.");
      const at = now();
      const cleared: PromptInjectionFlagRecord = {
        ...existing,
        status: "cleared",
        clearedBy: context.actor.id,
        clearedAt: at,
        clearReason: reason,
      };
      await store.saveInjectionFlag(cleared);
      await writeInjectionAudit(context, ids.injectionClear, "done", cleared, "cleared");
      await events?.publish(context, "copilot.injection.cleared", {
        id: cleared.id,
        sourceKind: cleared.sourceKind,
        sourceId: cleared.sourceId,
        clearedBy: context.actor.id,
      }, { subject: cleared.id }).catch(() => undefined);
      return promptInjectionFlagViewFromRecord(cleared);
    }),
  ];

  return { port, capabilities };
}
