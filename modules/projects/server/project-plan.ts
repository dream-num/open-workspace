import { WorkspaceError } from "@open-workspace/core/errors";
import type { ProjectPlan, TaskDiscussion } from "@open-workspace/core/projects";
import { isPlainDate } from "@open-workspace/intl/time";
import type { StoredGoalBinding } from "./project-repository.ts";

function taskIds(rows: StoredGoalBinding[]) {
  return new Set(rows.filter(row => row.resourceType === "todos.item").map(row => row.resourceId));
}

function references(rows: StoredGoalBinding[]) {
  const events = new Set(rows.filter(row => row.resourceType === "calendar.event").map(row => row.resourceId));
  const rooms = new Set(rows.filter(row => row.resourceType === "meet.meeting").map(row => row.resourceId));
  return (type: TaskDiscussion["type"], id: string) => (type === "calendar.event" ? events : rooms).has(id);
}

export function projectPlanFor(plan: ProjectPlan, rows: StoredGoalBinding[]) {
  const tasks = taskIds(rows);
  return projectPlanWhere(plan, id => tasks.has(id), references(rows));
}

export function projectPlanWhere(plan: ProjectPlan, keep: (id: string) => boolean,
  visible: (type: TaskDiscussion["type"], id: string) => boolean = () => true): ProjectPlan {
  return {
    ...plan,
    ...(plan.discussions && { discussions: plan.discussions.filter(link => keep(link.taskId) && visible(link.type, link.id)) }),
    ...(plan.featuredEvents && { featuredEvents: plan.featuredEvents.filter(id => visible("calendar.event", id)) }),
    ...(plan.baselines && { baselines: plan.baselines.filter(item => keep(item.taskId)) }),
    milestones: plan.milestones.map(item => ({ ...item, taskIds: item.taskIds.filter(keep) })),
    dependencies: plan.dependencies.filter(edge => keep(edge.before) && keep(edge.after)),
  };
}

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}

// Only the visible portion is replaced. A project manager may lack access to a contributor's tasks.
export function preparePlan(input: ProjectPlan, rows: StoredGoalBinding[], previous?: ProjectPlan): ProjectPlan {
  const tasks = taskIds(rows);
  const visible = references(rows);
  const readable = (link: TaskDiscussion) => tasks.has(link.taskId) && visible(link.type, link.id);
  const discussions = input.discussions === undefined ? previous?.discussions ?? []
    : [...(previous?.discussions ?? []).filter(link => !readable(link)), ...input.discussions];
  const featured = (id: string) => visible("calendar.event", id);
  const featuredEvents = input.featuredEvents === undefined ? previous?.featuredEvents ?? []
    : [...(previous?.featuredEvents ?? []).filter(id => !featured(id)), ...input.featuredEvents];
  if (input.discussions?.some(link => !readable(link)) || input.featuredEvents?.some(id => !featured(id))) {
    invalid("Select readable tasks, events and rooms linked to this project.");
  }
  if (discussions.length > 20000 || featuredEvents.length > 20000 ||
    new Set(discussions.map(link => JSON.stringify([link.taskId, link.type, link.id]))).size !== discussions.length ||
    new Set(featuredEvents).size !== featuredEvents.length) invalid("Too many or repeated schedule links.");
  const baselines = (previous?.baselines ?? []).filter(item => !tasks.has(item.taskId));
  const planned = new Set<string>();
  for (const { taskId, start, end } of input.baselines ?? previous?.baselines?.filter(item => tasks.has(item.taskId)) ?? []) {
    if (!tasks.has(taskId) || planned.has(taskId) || !isPlainDate(start) || !isPlainDate(end) || end < start) {
      invalid("Use one ordered pair of valid plan dates per readable task.");
    }
    planned.add(taskId);
    baselines.push({ taskId, start, end });
  }
  if (baselines.length > 20000) invalid("Too many planned tasks.");
  const ids = new Set<string>();
  const hidden = new Map(previous?.milestones.map(item => [item.id, item.taskIds.filter(id => !tasks.has(id))]));
  const milestones = input.milestones.map(item => {
    const title = item.title.trim();
    if (!title || !item.id.trim() || ids.has(item.id) || !isPlainDate(item.date)) invalid("Use distinct milestone IDs, names and valid calendar dates.");
    ids.add(item.id);
    if (item.taskIds.some(id => !tasks.has(id))) invalid("Choose a readable task linked to this project.");
    const links = [...new Set([...item.taskIds, ...(hidden.get(item.id) ?? [])])];
    if (links.length > 5000) invalid("This milestone has too many tasks.");
    return { id: item.id, title, date: item.date, done: item.done, taskIds: links };
  });
  for (const [id, links] of hidden) {
    if (links.length && !ids.has(id)) invalid("A milestone with unavailable tasks cannot be removed.");
  }

  const dependencies = input.dependencies.map(({ before, after }) => {
    if (!tasks.has(before) || !tasks.has(after)) invalid("Choose readable tasks linked to this project.");
    return { before, after };
  });
  for (const edge of previous?.dependencies ?? []) {
    if (!tasks.has(edge.before) || !tasks.has(edge.after)) dependencies.push(edge);
  }
  if (dependencies.length > 10000) invalid("Too many dependencies.");

  // Validate the complete graph, including hidden edges, without recursive traversal.
  const successors = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();
  for (const { before, after } of dependencies) {
    const next = successors.get(before) ?? new Set<string>();
    if (next.has(after)) invalid("A task dependency is repeated.");
    successors.set(before, next.add(after));
    if (!incoming.has(before)) incoming.set(before, 0);
    incoming.set(after, (incoming.get(after) ?? 0) + 1);
  }
  const queue = [...incoming.keys()].filter(id => !incoming.get(id));
  for (const id of queue) {
    for (const next of successors.get(id) ?? []) {
      const count = incoming.get(next)! - 1;
      incoming.set(next, count);
      if (!count) queue.push(next);
    }
  }
  if (queue.length !== incoming.size) invalid("A task cannot depend on itself, directly or through another task.");
  return { ...(discussions.length && { discussions }), ...(featuredEvents.length && { featuredEvents }),
    ...(baselines.length && { baselines }), objective: input.objective?.trim() || undefined, criteria: input.criteria?.trim() || undefined, milestones, dependencies };
}
