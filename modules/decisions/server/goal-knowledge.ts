import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_EVENTS,
  DECISION_GOAL_RESOURCE_TYPE,
} from "@open-workspace/core/decision-goals";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import type { DecisionGoalsRepository } from "./goal-repository.ts";
import type { DecisionGoalsService } from "./goal-service.ts";

/*
 * Knowledge & Ontology IndexedSource for Decision Goals (ADR 0117).
 *
 * Indexes Decision Goal titles, summaries, bound resource lists, and archive snapshots into
 * workspace Knowledge search and authorizes every Ontology fact derived from `decisions.goal`
 * events strictly under the caller's live `requireGoalAccess(..., "read")` permission.
 */

export function createGoalPassageSource(options: {
  goalsRepository: DecisionGoalsRepository;
  goalsService: DecisionGoalsService;
}): IndexedSource {
  const { goalsRepository, goalsService } = options;

  return {
    module: "decisions",
    events: [
      DECISION_GOAL_EVENTS.goalCreated,
      DECISION_GOAL_EVENTS.goalUpdated,
      DECISION_GOAL_EVENTS.goalArchived,
      DECISION_GOAL_EVENTS.goalReopened,
      DECISION_GOAL_EVENTS.resourceBound,
      DECISION_GOAL_EVENTS.approvalLinked,
      DECISION_GOAL_EVENTS.reportGenerated,
    ],

    async readableRevisions(context: ExecutionContext, resources: readonly ResourceRef[]) {
      if (context.role === "guest" || context.actor.kind === "service") {
        return resources.map(() => undefined);
      }
      const out: (string | undefined)[] = [];
      for (const res of resources) {
        if (res.workspace !== context.workspace || res.type !== DECISION_GOAL_RESOURCE_TYPE || res.source) {
          out.push(undefined);
          continue;
        }
        try {
          const { goal } = await goalsService.requireGoalAccess(context, res.id, "read");
          out.push(String(goal.version));
        } catch {
          out.push(undefined);
        }
      }
      return out;
    },

    async editableResources(context: ExecutionContext, resources: readonly ResourceRef[]) {
      const out = new Set<string>();
      if (context.role === "guest" || context.actor.kind === "service") return out;
      for (const res of resources) {
        if (res.workspace !== context.workspace || res.type !== DECISION_GOAL_RESOURCE_TYPE || res.source) continue;
        try {
          await goalsService.requireGoalAccess(context, res.id, "collect");
          out.add(res.id);
        } catch {
          // Not editable by caller.
        }
      }
      return out;
    },

    async read(resource: ResourceRef) {
      if (resource.type !== DECISION_GOAL_RESOURCE_TYPE) return undefined;
      const goal = await goalsRepository.getGoal(resource.workspace, resource.id);
      if (!goal) return undefined;
      const [bindings, linkedIds, reports] = await Promise.all([
        goalsRepository.listBindings(resource.workspace, goal.id),
        goalsRepository.listLinkedDecisionIds(resource.workspace, goal.id),
        goalsRepository.listReports(resource.workspace, goal.id),
      ]);
      const lines: string[] = [
        `Decision Goal: ${goal.title} (${goal.state})`,
        ...(goal.summary ? [goal.summary] : []),
        ...(bindings.length
          ? [`Bound resources: ${bindings.map((b) => `${b.title ?? b.resourceId} (${b.bindingRole}${b.pinnedRevision ? `, ${b.pinnedRevision}` : ""})`).join("; ")}`]
          : []),
        ...(linkedIds.length ? [`Linked decisions: ${linkedIds.length}`] : []),
        ...(reports.length ? [`Generated reports: ${reports.map((r) => `${r.title} (${r.format})`).join("; ")}`] : []),
      ];
      return {
        resource,
        revision: String(goal.version),
        updatedAt: goal.updatedAt,
        places: [],
        passages: [
          {
            key: `goal:${goal.id}:overview`,
            language: "en",
            text: lines.join("\n"),
            anchor: { kind: "source", href: `#/decisions/goals/${encodeURIComponent(goal.id)}` },
          },
        ],
      };
    },

    async affected(event: EventEnvelope) {
      const data = (event.data ?? {}) as Record<string, unknown>;
      const id =
        typeof data.goalId === "string"
          ? data.goalId
          : typeof data.id === "string"
            ? data.id
            : undefined;
      return id ? [{ workspace: event.workspace, type: DECISION_GOAL_RESOURCE_TYPE, id }] : [];
    },

    async existing(workspace: string, after: string | undefined, limit: number) {
      const all = await goalsRepository.listGoals(workspace, { limit: 500 });
      const startIndex = after ? Math.max(0, all.findIndex((g) => g.id === after) + 1) : 0;
      const page = all.slice(startIndex, startIndex + Math.max(1, limit));
      const hasMore = startIndex + page.length < all.length;
      return {
        resources: page.map((g) => ({ workspace, type: DECISION_GOAL_RESOURCE_TYPE, id: g.id })),
        ...(hasMore && page.length > 0 ? { nextCursor: page[page.length - 1]!.id } : {}),
      };
    },
  };
}
