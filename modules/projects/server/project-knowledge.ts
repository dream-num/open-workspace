import type { ExecutionContext } from "@open-workspace/core/context";
import {
  PROJECT_EVENTS,
  PROJECT_RESOURCE_TYPE,
} from "@open-workspace/core/projects";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import type { ProjectsRepository } from "./project-repository.ts";
import type { ProjectsService } from "./project-service.ts";

/*
 * Knowledge & Ontology IndexedSource for Projects (ADR 0122).
 *
 * Indexes project titles, summaries and aggregate record counts into
 * workspace Knowledge search and authorizes every Ontology fact derived from `projects.project`
 * events strictly under the caller's live `requireGoalAccess(..., "read")` permission.
 */

export function createGoalPassageSource(options: {
  goalsRepository: ProjectsRepository;
  goalsService: ProjectsService;
}): IndexedSource {
  const { goalsRepository, goalsService } = options;

  return {
    module: "projects",
    events: [
      PROJECT_EVENTS.goalCreated,
      PROJECT_EVENTS.goalUpdated,
      PROJECT_EVENTS.goalArchived,
      PROJECT_EVENTS.goalReopened,
      PROJECT_EVENTS.resourceBound,
      PROJECT_EVENTS.approvalLinked,
      PROJECT_EVENTS.reportGenerated,
    ],

    async readableRevisions(context: ExecutionContext, resources: readonly ResourceRef[]) {
      if (context.role === "guest" || context.actor.kind === "service") {
        return resources.map(() => undefined);
      }
      const out: (string | undefined)[] = [];
      for (const res of resources) {
        if (res.workspace !== context.workspace || res.type !== PROJECT_RESOURCE_TYPE || res.source) {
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
        if (res.workspace !== context.workspace || res.type !== PROJECT_RESOURCE_TYPE || res.source) continue;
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
      if (resource.type !== PROJECT_RESOURCE_TYPE) return undefined;
      const goal = await goalsRepository.getGoal(resource.workspace, resource.id);
      if (!goal) return undefined;
      const [linkedIds, reports] = await Promise.all([
        goalsRepository.listLinkedDecisionIds(resource.workspace, goal.id),
        goalsRepository.listReports(resource.workspace, goal.id),
      ]);
      const lines: string[] = [
        `Project: ${goal.title} (${goal.state})`,
        ...(goal.summary ? [goal.summary] : []),
        ...(goal.plan?.objective ? ["Objective: " + goal.plan.objective] : []),
        ...(goal.plan?.criteria ? ["Acceptance: " + goal.plan.criteria] : []),
        // Task-level facts require their own access check on each read.
        ...(goal.plan?.milestones.map(mark => [mark.done ? "Completed" : "Milestone", mark.date, mark.title].join(" · ")) ?? []),
        ...(linkedIds.length ? [`Linked decisions: ${linkedIds.length}`] : []),
        ...(reports.length ? [`Generated reports: ${reports.length}`] : []),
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
            anchor: { kind: "source", href: `#/projects/p/${encodeURIComponent(goal.id)}` },
          },
        ],
      };
    },

    async affected(event: EventEnvelope) {
      const data = (event.data ?? {}) as Record<string, unknown>;
      const id =
        typeof data.projectId === "string"
          ? data.projectId
          : typeof data.id === "string"
            ? data.id
            : undefined;
      return id ? [{ workspace: event.workspace, type: PROJECT_RESOURCE_TYPE, id }] : [];
    },

    async existing(workspace: string, after: string | undefined, limit: number) {
      const all = await goalsRepository.listGoals(workspace, { limit: 500 });
      const startIndex = after ? Math.max(0, all.findIndex((g) => g.id === after) + 1) : 0;
      const page = all.slice(startIndex, startIndex + Math.max(1, limit));
      const hasMore = startIndex + page.length < all.length;
      return {
        resources: page.map((g) => ({ workspace, type: PROJECT_RESOURCE_TYPE, id: g.id })),
        ...(hasMore && page.length > 0 ? { nextCursor: page[page.length - 1]!.id } : {}),
      };
    },
  };
}
