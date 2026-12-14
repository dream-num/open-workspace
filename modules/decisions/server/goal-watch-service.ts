import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_EVENTS,
  GOAL_WATCH_KINDS,
  GOAL_WATCH_STATUSES,
  type GoalWatch,
  type GoalWatchKind,
  type GoalWatchStatus,
} from "@open-workspace/core/decision-goals";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Events } from "@open-workspace/server-core/events";
import {
  materializeGoalWatch,
  type DecisionGoalsRepository,
  type StoredGoalWatch,
} from "./goal-repository.ts";
import type { GoalAdvisorService } from "./goal-advisor-service.ts";
import type { DecisionGoalsService } from "./goal-service.ts";
import type { DecisionsRepository } from "./repository.ts";
import type { createDecisionReviewGovernanceService } from "./review-service.ts";

/*
 * Post-Decision Review & Drift Watchdog (ADR 0117).
 *
 * Watches post-decision triggers (`date`, `file_change`, `smart_table_field`,
 * `outside_record_field`, `review_due`). When a watch trips — for instance,
 * when an approved quote file is unlocked or edited past its approved version —
 * it marks the watch `triggered`, records a `watch_triggered` advisor finding,
 * brings forward a BP76 post-decision review (`broughtForwardReason`), and
 * publishes `decisions.goal.watch.triggered`.
 */

export interface GoalWatchServiceOptions {
  goalsRepository: DecisionGoalsRepository;
  goalsService: DecisionGoalsService;
  advisorService: GoalAdvisorService;
  decisionsRepository: DecisionsRepository;
  reviewService: ReturnType<typeof createDecisionReviewGovernanceService>;
  events: Events;
  now?: () => number;
}

export interface CreateGoalWatchInput {
  goalId: string;
  decisionId?: string;
  kind: GoalWatchKind;
  target: Record<string, unknown>;
  conditionSummary: string;
}

function normalizeResourceType(raw: string): string {
  const trimmed = raw.trim();
  return trimmed === "file" ? "drive.file" : trimmed;
}

function systemContext(workspace: string): ExecutionContext {
  return {
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: ["read", "write"],
    channel: "automation",
    requestId: randomUUID(),
  };
}

export function createGoalWatchService(options: GoalWatchServiceOptions) {
  const now = options.now ?? Date.now;
  const {
    goalsRepository,
    goalsService,
    advisorService,
    decisionsRepository,
    reviewService,
    events,
  } = options;

  async function createWatch(
    context: ExecutionContext,
    input: CreateGoalWatchInput,
  ): Promise<GoalWatch> {
    await goalsService.requireGoalAccess(context, input.goalId, "collect");
    if (!GOAL_WATCH_KINDS.includes(input.kind)) {
      throw new WorkspaceError("invalid_input", `Unsupported watch kind: ${String(input.kind)}`);
    }
    const conditionSummary = input.conditionSummary?.trim();
    if (!conditionSummary) {
      throw new WorkspaceError("invalid_input", "Watch conditionSummary is required.");
    }
    const at = now();
    const stored: StoredGoalWatch = {
      id: randomUUID(),
      workspaceId: context.workspace,
      goalId: input.goalId,
      decisionId: input.decisionId?.trim() || null,
      kind: input.kind,
      targetJson: JSON.stringify(input.target ?? {}),
      conditionSummary,
      status: "watching",
      triggeredAt: null,
      triggerDetailJson: null,
      linkedReviewId: null,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
    };
    await goalsRepository.insertWatch(stored);
    return materializeGoalWatch(stored);
  }

  async function listWatches(
    context: ExecutionContext,
    goalId: string,
    status?: GoalWatchStatus,
  ): Promise<GoalWatch[]> {
    await goalsService.requireGoalAccess(context, goalId, "read");
    if (status && !GOAL_WATCH_STATUSES.includes(status)) {
      throw new WorkspaceError("invalid_input", `Unsupported watch status: ${String(status)}`);
    }
    const rows = await goalsRepository.listWatches(context.workspace, {
      goalId,
      ...(status ? { status } : {}),
    });
    return rows.map(materializeGoalWatch);
  }

  async function dismissWatch(
    context: ExecutionContext,
    goalId: string,
    watchId: string,
  ): Promise<GoalWatch> {
    await goalsService.requireGoalAccess(context, goalId, "collect");
    const existing = await goalsRepository.getWatch(context.workspace, watchId);
    if (!existing || existing.goalId !== goalId) {
      throw new WorkspaceError("not_found", `Watch "${watchId}" was not found on this goal.`);
    }
    const next: StoredGoalWatch = {
      ...existing,
      status: "dismissed",
      updatedAt: now(),
    };
    await goalsRepository.updateWatch(next);
    return materializeGoalWatch(next);
  }

  async function triggerWatch(
    context: ExecutionContext,
    watch: StoredGoalWatch,
    reason: string,
    detail: Record<string, unknown>,
  ): Promise<GoalWatch> {
    const at = now();
    const goal = await goalsRepository.getGoal(watch.workspaceId, watch.goalId);
    let linkedReviewId = watch.linkedReviewId;

    // Bring forward a BP76 post-decision review if a linked decided decision exists.
    const candidateDecisionIds = [
      ...(watch.decisionId ? [watch.decisionId] : []),
      ...(goal?.primaryDecisionId ? [goal.primaryDecisionId] : []),
      ...(await goalsRepository.listLinkedDecisionIds(watch.workspaceId, watch.goalId)),
    ];
    for (const dId of [...new Set(candidateDecisionIds)]) {
      const dec = await decisionsRepository.getDecision(watch.workspaceId, dId);
      if (!dec || (dec.state !== "decided" && dec.state !== "carrying_out")) continue;
      const sysCtx = systemContext(watch.workspaceId);
      try {
        const scheduled = await reviewService.scheduleReview(sysCtx, {
          decisionId: dec.id,
          dueAt: at,
          broughtForwardReason: reason,
        });
        linkedReviewId = scheduled.id;
        await reviewService
          .triggerDueReviews(sysCtx, { asOf: at, decisionId: dec.id, broughtForwardReason: reason })
          .catch(() => undefined);
      } catch {
        // A due review may already exist; leave existing review intact.
      }
      break;
    }

    const updated: StoredGoalWatch = {
      ...watch,
      status: "triggered",
      triggeredAt: at,
      triggerDetailJson: JSON.stringify(detail),
      linkedReviewId: linkedReviewId ?? null,
      updatedAt: at,
    };
    await goalsRepository.updateWatch(updated);

    await advisorService
      .recordAdvisorFinding(systemContext(watch.workspaceId), {
        goalId: watch.goalId,
        kind: "watch_triggered",
        severity: "high",
        title: `Post-decision watch triggered: ${watch.conditionSummary.slice(0, 100)}`,
        summary: reason,
        sourcePath: "rule",
      })
      .catch(() => undefined);

    await events.publish(context, DECISION_GOAL_EVENTS.watchTriggered, {
      goalId: watch.goalId,
      watchId: updated.id,
      kind: updated.kind,
      reason,
      ...(linkedReviewId ? { linkedReviewId } : {}),
    }, { subject: watch.goalId });

    return materializeGoalWatch(updated);
  }

  async function evaluateWatches(
    context: ExecutionContext,
    goalId?: string,
  ): Promise<{ evaluated: number; triggered: GoalWatch[] }> {
    if (goalId) {
      await goalsService.requireGoalAccess(context, goalId, "collect");
    }
    const watches = await goalsRepository.listWatches(context.workspace, {
      ...(goalId ? { goalId } : {}),
      status: "watching",
    });
    const at = now();
    const triggered: GoalWatch[] = [];
    for (const w of watches) {
      let target: Record<string, unknown> = {};
      try {
        target = JSON.parse(w.targetJson) as Record<string, unknown>;
      } catch {
        target = {};
      }
      if (w.kind === "date" || w.kind === "review_due") {
        const triggerAtRaw = typeof target.triggerAt === "string"
          ? Date.parse(target.triggerAt)
          : typeof target.dueAt === "string"
            ? Date.parse(target.dueAt)
            : typeof target.triggerAtMs === "number"
              ? target.triggerAtMs
              : NaN;
        if (Number.isFinite(triggerAtRaw) && triggerAtRaw <= at) {
          const fired = await triggerWatch(
            context,
            w,
            `Scheduled post-decision checkpoint reached: ${w.conditionSummary}`,
            { evaluatedAt: new Date(at).toISOString(), triggerAt: new Date(triggerAtRaw).toISOString() },
          );
          triggered.push(fired);
        }
      }
    }
    return { evaluated: watches.length, triggered };
  }

  async function onResourceChanged(
    workspaceId: string,
    resource: ResourceRef,
    detail: {
      revision?: string;
      nativeRevision?: number;
      versionNumber?: number;
      actorId?: string;
      eventType: string;
      summary?: string;
    },
  ): Promise<void> {
    const normType = normalizeResourceType(resource.type);
    const sysCtx = systemContext(workspaceId);
    const activeWatches = await goalsRepository.listWatches(workspaceId, { status: "watching" });
    const triggeredGoalIds = new Set<string>();

    for (const w of activeWatches) {
      if (w.kind !== "file_change" && w.kind !== "smart_table_field") continue;
      let target: Record<string, unknown> = {};
      try {
        target = JSON.parse(w.targetJson) as Record<string, unknown>;
      } catch {
        target = {};
      }
      const targetType = typeof target.resourceType === "string"
        ? normalizeResourceType(target.resourceType)
        : "drive.file";
      const targetId = typeof target.resourceId === "string"
        ? target.resourceId
        : typeof target.fileId === "string"
          ? target.fileId
          : "";
      if (targetType !== normType || targetId !== resource.id) continue;

      const reason = detail.summary?.trim()
        || `Watched resource changed (${detail.eventType})${detail.versionNumber ? ` to v${detail.versionNumber}` : ""}${detail.nativeRevision !== undefined ? ` (rev ${detail.nativeRevision})` : ""}.`;
      await triggerWatch(sysCtx, w, reason, {
        resourceType: normType,
        resourceId: resource.id,
        ...detail,
      });
      triggeredGoalIds.add(w.goalId);
    }

    // Also auto-detect post-decision drift on any primary artifact bound to a goal whose decision is already decided.
    const bindings = await goalsRepository.findBindingsByResource(workspaceId, normType, resource.id);
    for (const b of bindings) {
      if (b.bindingRole !== "primary_artifact" || triggeredGoalIds.has(b.goalId)) continue;
      const goal = await goalsRepository.getGoal(workspaceId, b.goalId);
      if (!goal) continue;
      const linkedIds = [...new Set([
        ...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []),
        ...(await goalsRepository.listLinkedDecisionIds(workspaceId, goal.id)),
      ])];
      let decidedId: string | undefined;
      for (const dId of linkedIds) {
        const dec = await decisionsRepository.getDecision(workspaceId, dId);
        if (dec && (dec.state === "decided" || dec.state === "carrying_out")) {
          decidedId = dec.id;
          break;
        }
      }
      if (!decidedId) continue;

      const at = now();
      const autoWatch: StoredGoalWatch = {
        id: randomUUID(),
        workspaceId,
        goalId: goal.id,
        decisionId: decidedId,
        kind: "file_change",
        targetJson: JSON.stringify({
          resourceType: normType,
          resourceId: resource.id,
          ...(b.pinnedRevision ? { pinnedRevision: b.pinnedRevision } : {}),
          ...(b.pinnedNativeRevision !== null ? { pinnedNativeRevision: b.pinnedNativeRevision } : {}),
        }),
        conditionSummary: `Approved artifact "${b.title ?? resource.id}" modified after decision`,
        status: "watching",
        triggeredAt: null,
        triggerDetailJson: null,
        linkedReviewId: null,
        createdBy: SYSTEM_ACTOR.id,
        createdAt: at,
        updatedAt: at,
      };
      await goalsRepository.insertWatch(autoWatch);
      const reason = detail.summary?.trim()
        || `Approved primary artifact "${b.title ?? resource.id}" changed (${detail.eventType})${detail.versionNumber ? ` to v${detail.versionNumber}` : ""}. Post-decision review brought forward.`;
      await triggerWatch(sysCtx, autoWatch, reason, {
        resourceType: normType,
        resourceId: resource.id,
        ...detail,
      });
    }
  }

  return {
    createWatch,
    listWatches,
    dismissWatch,
    evaluateWatches,
    onResourceChanged,
  };
}

export type GoalWatchService = ReturnType<typeof createGoalWatchService>;
