import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionState, EvidenceItem } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  EVIDENCE_EXTRACTION_EVENTS,
  knowledgeEvidenceExtractUse,
} from "@open-workspace/core/knowledge";
import type { Events } from "@open-workspace/server-core/events";
import type {
  DecisionExtractionIntakePort,
  EvidenceExtractionRepository,
  RecordBatchedExtractionProposalsInput,
  RecordBatchedExtractionProposalsResult,
  StoredEvidenceExtractionBatch,
} from "@open-workspace/server-core/evidence-extraction";
import { isModelConfigured, type ModelService } from "@open-workspace/server-core/models";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { ProjectRecordsRepository, StoredDecision } from "./repository.ts";

/*
 * Batched Owner Intake & Review Inbox for Forward-Only Evidence Extraction (BP92; Z.17 E.3, E.7, E.16).
 *
 *   - Guarantees AT MOST ONE Part K attention item (`projects.extraction.batched`) per
 *     `(workspaceId, decisionId, ownerUserId, windowKey)` via `evidence_extraction_batches`
 *     AND `notifications.notify` business-key deduplication (NEVER one card per extracted item!).
 *   - Exposes `DECISION_EXTRACTION_INTAKE_PORT` so `modules/knowledge` delivers batched proposals
 *     without any module-to-module import.
 *   - Serves `projects.extraction.inbox`: lists pending (or resolved) inferred extraction proposals
 *     for one decision or for the signed-in caller (strictly honoring live source-rights redaction
 *     and E.3 author-only confirmation/rejection rules).
 */

const DECISION_RESOURCE = "projects.decision";

export interface DecisionExtractionIntakeOptions {
  extractionRepository?: EvidenceExtractionRepository;
  projectRecordsRepository: ProjectRecordsRepository;
  evidenceService: DecisionEvidenceService;
  events: Events;
  notifications?: Notifications;
  models?: () => ModelService | undefined;
  now?: () => number;
}

export interface ExtractionInboxItemView {
  decisionId: string;
  decisionQuestion: string;
  decisionState: DecisionState;
  item: EvidenceItem;
  redacted: boolean;
  redactedReason?: string;
  canConfirm: boolean;
  canReject: boolean;
  confidence?: number;
  basis: string[];
  sourceKind?: string;
  modelUse?: string;
  modelId?: string;
  releaseId?: string;
}

export interface ExtractionBatchView {
  id: string;
  decisionId: string;
  ownerUserId: string;
  attentionItemId: string;
  windowKey: string;
  proposedEvidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ExtractionInboxResult {
  modelsConfigured: boolean;
  decisionId?: string;
  pendingCount: number;
  items: ExtractionInboxItemView[];
  batches: ExtractionBatchView[];
}

export interface ExtractionInboxQueryInput {
  decisionId?: string;
  includeResolved?: boolean;
  limit?: number;
}

function fingerprintOf(capability: string, input: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify([capability, input])).digest("hex").slice(0, 24);
}

function defaultWindowKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function isOutsideAgentOrAutomation(context: ExecutionContext): boolean {
  if (context.actor.kind === "system") return false;
  if (context.delegation) return true;
  if (context.actor.kind === "agent") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp" || context.channel === "automation") return true;
  return false;
}

function isExtractionOriginated(item: EvidenceItem): boolean {
  return (
    item.provenance.wasGeneratedBy.kind === "extraction_run"
    || item.provenance.wasGeneratedBy.useId === knowledgeEvidenceExtractUse
    || typeof item.metadata?.extractionRunId === "string"
  );
}

function formatBatchView(b: StoredEvidenceExtractionBatch): ExtractionBatchView {
  return {
    id: b.id,
    decisionId: b.decisionId,
    ownerUserId: b.ownerUserId,
    attentionItemId: b.attentionItemId,
    windowKey: b.windowKey,
    proposedEvidenceIds: [...b.proposedEvidenceIds],
    createdAt: new Date(b.createdAt).toISOString(),
    updatedAt: new Date(b.updatedAt).toISOString(),
  };
}

function canReviewItem(
  context: ExecutionContext,
  decision: Pick<StoredDecision, "ownerId" | "deciderIds">,
  item: EvidenceItem,
  redacted: boolean,
): boolean {
  if (redacted) return false;
  if (item.assertion !== "inferred") return false;
  if (isOutsideAgentOrAutomation(context)) return false;
  if (context.actor.kind === "system") return true;
  if (item.kind === "position") {
    // E.3 strict author-only rule for positions.
    return item.authorId === context.actor.id;
  }
  return (
    item.authorId === context.actor.id
    || decision.ownerId === context.actor.id
    || decision.deciderIds.includes(context.actor.id)
  );
}

function toInboxEntry(
  context: ExecutionContext,
  decision: Pick<StoredDecision, "id" | "question" | "state" | "ownerId" | "deciderIds">,
  item: EvidenceItem,
  redacted: boolean,
  redactedReason?: string,
): ExtractionInboxItemView {
  const canAct = canReviewItem(context, decision, item, redacted);
  const meta = item.metadata ?? {};
  const modelUse = !redacted
    ? (item.provenance.wasGeneratedBy.useId ?? (typeof meta.modelUse === "string" ? meta.modelUse : undefined))
    : undefined;
  const modelId = !redacted
    ? (item.provenance.wasGeneratedBy.modelId ?? (typeof meta.modelId === "string" ? meta.modelId : undefined))
    : undefined;
  const releaseId = !redacted
    ? (item.provenance.wasGeneratedBy.releaseId ?? (typeof meta.releaseId === "string" ? meta.releaseId : undefined))
    : undefined;
  const sourceKind = !redacted && typeof meta.sourceKind === "string" ? meta.sourceKind : undefined;

  return {
    decisionId: decision.id,
    decisionQuestion: decision.question,
    decisionState: decision.state,
    item,
    redacted,
    ...(redactedReason ? { redactedReason } : {}),
    canConfirm: canAct,
    canReject: canAct,
    ...(item.provenance.confidence !== undefined ? { confidence: item.provenance.confidence } : {}),
    basis: redacted ? [] : [...(item.basis ?? [])],
    ...(sourceKind ? { sourceKind } : {}),
    ...(modelUse ? { modelUse } : {}),
    ...(modelId ? { modelId } : {}),
    ...(releaseId ? { releaseId } : {}),
  };
}

function memoryBatchesStore(): Pick<
  EvidenceExtractionRepository,
  "atomically" | "getBatchByWindow" | "upsertBatch" | "listBatchesForDecision" | "listBatchesForOwner"
> {
  const map = new Map<string, StoredEvidenceExtractionBatch>();
  const keyOf = (w: string, d: string, o: string, wk: string) => `${w}\u0000${d}\u0000${o}\u0000${wk}`;
  let queue: Promise<void> = Promise.resolve();
  const store = {
    async atomically<T>(work: (s: EvidenceExtractionRepository) => Promise<T>): Promise<T> {
      const prev = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await work(store as unknown as EvidenceExtractionRepository);
      } finally {
        release();
      }
    },
    async getBatchByWindow(w: string, d: string, o: string, wk: string) {
      const hit = map.get(keyOf(w, d, o, wk));
      return hit ? { ...hit, proposedEvidenceIds: [...hit.proposedEvidenceIds] } : undefined;
    },
    async upsertBatch(b: StoredEvidenceExtractionBatch) {
      map.set(keyOf(b.workspaceId, b.decisionId, b.ownerUserId, b.windowKey), {
        ...b,
        proposedEvidenceIds: [...b.proposedEvidenceIds],
      });
    },
    async listBatchesForDecision(w: string, d: string, limit = 50) {
      return [...map.values()]
        .filter((b) => b.workspaceId === w && b.decisionId === d)
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, limit);
    },
    async listBatchesForOwner(w: string, o: string, limit = 50) {
      return [...map.values()]
        .filter((b) => b.workspaceId === w && b.ownerUserId === o)
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, limit);
    },
  };
  return store;
}

export function createDecisionExtractionIntakeService(options: DecisionExtractionIntakeOptions) {
  const { projectRecordsRepository, evidenceService, events, notifications } = options;
  const batchesStore = options.extractionRepository ?? memoryBatchesStore();
  const now = options.now ?? Date.now;

  async function recordBatchedProposals(
    context: ExecutionContext,
    input: RecordBatchedExtractionProposalsInput,
  ): Promise<RecordBatchedExtractionProposalsResult | undefined> {
    const uniqueIds = [...new Set(input.proposedEvidenceIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return undefined;

    const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision) return undefined;

    const ownerUserId = decision.ownerId;
    const at = now();
    const windowKey = input.windowKey?.trim() || defaultWindowKey(at);
    const attentionItemId = `projects.extraction.batch:${decision.id}:${ownerUserId}:${windowKey}`;

    let savedBatch!: StoredEvidenceExtractionBatch;
    let createdNewAttentionItem = false;

    await batchesStore.atomically(async (store) => {
      const existing = await store.getBatchByWindow(context.workspace, decision.id, ownerUserId, windowKey);
      if (existing) {
        const mergedIds = [...new Set([...existing.proposedEvidenceIds, ...uniqueIds])];
        savedBatch = {
          ...existing,
          proposedEvidenceIds: mergedIds,
          updatedAt: at,
        };
        await store.upsertBatch(savedBatch);
        createdNewAttentionItem = false;
      } else {
        savedBatch = {
          id: randomUUID(),
          workspaceId: context.workspace,
          decisionId: decision.id,
          ownerUserId,
          attentionItemId,
          windowKey,
          proposedEvidenceIds: uniqueIds,
          createdAt: at,
          updatedAt: at,
        };
        await store.upsertBatch(savedBatch);
        createdNewAttentionItem = true;
      }
    });

    // Emit EXACTLY ONE Part K batched attention item per `(decisionId, ownerUserId, windowKey)`.
    if (createdNewAttentionItem && notifications && ownerUserId) {
      const inboxInput = { decisionId: decision.id };
      await notifications.notify(context, {
        recipients: [ownerUserId],
        includeActor: true,
        app: "projects",
        category: "decision",
        key: attentionItemId,
        title: {
          id: "projects.notify.extractionBatched",
          params: { count: savedBatch.proposedEvidenceIds.length, question: decision.question },
        },
        body: { id: "projects.notify.extractionBatchedBody" },
        link: `/#/projects/${encodeURIComponent(decision.id)}`,
        resource: { type: DECISION_RESOURCE, id: decision.id },
        actor: context.actor.id,
        attention: {
          kind: "projects.extraction.batched",
          level: "P2",
          levelReason: "Inferred evidence proposals extracted for this decision were batched into one review item.",
          decision: true,
          actions: [
            {
              id: "review_extraction_inbox",
              label: "Review inferred proposals",
              capability: "projects.extraction.inbox",
              input: inboxInput,
              fingerprint: fingerprintOf("projects.extraction.inbox", inboxInput),
              primary: true,
              style: "primary",
            },
          ],
          secondLevelLinks: [
            {
              kind: "other",
              label: "Open decision",
              href: `/#/projects/${encodeURIComponent(decision.id)}`,
            },
          ],
        },
      }).catch(() => undefined);
    }

    await events.publish(
      context,
      EVIDENCE_EXTRACTION_EVENTS.batched,
      {
        batchId: savedBatch.id,
        decisionId: savedBatch.decisionId,
        ownerUserId: savedBatch.ownerUserId,
        attentionItemId: savedBatch.attentionItemId,
        windowKey: savedBatch.windowKey,
        proposedEvidenceIds: savedBatch.proposedEvidenceIds,
        proposedCount: savedBatch.proposedEvidenceIds.length,
        runId: input.runId,
        batchedAt: new Date(savedBatch.updatedAt).toISOString(),
      },
      { subject: savedBatch.decisionId },
    );

    return {
      batch: savedBatch,
      createdNewAttentionItem,
    };
  }

  async function listExtractionInbox(
    context: ExecutionContext,
    input: ExtractionInboxQueryInput = {},
  ): Promise<ExtractionInboxResult> {
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access decision extraction proposals.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision extraction proposals.");
    }

    const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
    const modelsPort = options.models?.();
    const modelsConfigured = await isModelConfigured(modelsPort, context.workspace);

    if (input.decisionId) {
      // `listEvidenceDetailed` enforces BOTH live decision read permissions AND live source-rights redaction!
      const detailed = await evidenceService.listEvidenceDetailed(context, {
        decisionId: input.decisionId,
        ...(input.includeResolved ? {} : { assertion: "inferred" }),
        limit,
      });
      const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
      if (!decision) {
        throw new WorkspaceError("not_found", "Decision not found.");
      }

      const items = detailed.entries
        .filter((entry) => isExtractionOriginated(entry.item))
        .map((entry) =>
          toInboxEntry(context, decision, entry.item, entry.redacted, entry.redactedReason),
        );

      const pendingCount = items.filter((e) => e.item.assertion === "inferred").length;
      const rawBatches = await batchesStore.listBatchesForDecision(context.workspace, decision.id, 25);
      const visibleBatches = rawBatches.filter(
        (b) => b.ownerUserId === context.actor.id || decision.deciderIds.includes(context.actor.id),
      );

      return {
        modelsConfigured,
        decisionId: decision.id,
        pendingCount,
        items,
        batches: visibleBatches.map(formatBatchView),
      };
    }

    // Without decisionId: strictly caller-scoped (inferred items attributed to caller + owned decisions).
    const seenEvidenceIds = new Set<string>();
    const inboxItems: ExtractionInboxItemView[] = [];

    // 1. All pending inferred positions attributed to caller (strictly caller-scoped via BP89).
    const mine = await evidenceService.listMyInferredPositions(context, limit);
    for (const entry of mine) {
      if (!isExtractionOriginated(entry.item)) continue;
      if (seenEvidenceIds.has(entry.item.id)) continue;
      seenEvidenceIds.add(entry.item.id);
      const dec = await projectRecordsRepository.getDecision(context.workspace, entry.decisionId);
      if (!dec) continue;
      inboxItems.push(toInboxEntry(context, dec, entry.item, entry.redacted));
    }

    // 2. Pending inferred extraction items on decisions owned by caller (batched owner review).
    // E.14 invariant: NEVER expose another person's unconfirmed inferred `position` in cross-decision inbox!
    const ownerBatches = await batchesStore.listBatchesForOwner(context.workspace, context.actor.id, 50);
    const ownedDecisionIds = [...new Set(ownerBatches.map((b) => b.decisionId))];
    const readableOwnedDecisionIds = new Set<string>();
    for (const decId of ownedDecisionIds) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, decId);
      if (!dec) continue;
      try {
        const detailed = await evidenceService.listEvidenceDetailed(context, {
          decisionId: decId,
          ...(input.includeResolved ? {} : { assertion: "inferred" }),
          limit: Math.max(1, limit - inboxItems.length),
        });
        readableOwnedDecisionIds.add(decId);
        if (inboxItems.length >= limit) continue;
        for (const entry of detailed.entries) {
          if (!isExtractionOriginated(entry.item)) continue;
          if (entry.item.kind === "position" && entry.item.authorId !== context.actor.id) continue;
          if (seenEvidenceIds.has(entry.item.id)) continue;
          seenEvidenceIds.add(entry.item.id);
          inboxItems.push(toInboxEntry(context, dec, entry.item, entry.redacted, entry.redactedReason));
          if (inboxItems.length >= limit) break;
        }
      } catch {
        // Decision may no longer be readable; skip fail-closed.
      }
    }

    const pendingCount = inboxItems.filter((e) => e.item.assertion === "inferred").length;
    const visibleOwnerBatches = ownerBatches.filter((b) => readableOwnedDecisionIds.has(b.decisionId));
    return {
      modelsConfigured,
      pendingCount,
      items: inboxItems,
      batches: visibleOwnerBatches.map(formatBatchView),
    };
  }

  const intakePort: DecisionExtractionIntakePort = {
    recordBatchedProposals,
  };

  return {
    recordBatchedProposals,
    listExtractionInbox,
    intakePort,
  };
}

export type DecisionExtractionIntakeService = ReturnType<typeof createDecisionExtractionIntakeService>;
