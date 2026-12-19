import type { TaskState } from "@open-workspace/core/task";
import { positionFromCounts, type TaskPositionCounts, type TaskRecord, type TaskRepository } from "./repository.ts";

/* Tasks kept in memory: the repository's second implementation, for tests and for trying the server without a database. */
export function memoryTasks(): TaskRepository {
  let tasks = new Map<string, TaskRecord>();
  const copy = (task: TaskRecord): TaskRecord => structuredClone(task);
  const waitingStates: TaskState[] = ["queued", "waiting", "retrying"];
  const order = (left: TaskRecord, right: TaskRecord) =>
    (left.priority === right.priority ? 0 : left.priority === "interactive" ? -1 : 1) || left.createdAt - right.createdAt || left.id.localeCompare(right.id);
  const byKey = (workspace: string, kind: string, key: string) => [...tasks.values()].find(
    (task) => task.workspace === workspace && task.kind === kind && task.idempotencyKey === key);
  const store: TaskRepository = {
    async add(task) {
      const there = task.idempotencyKey === undefined ? undefined
        : byKey(task.workspace, task.kind, task.idempotencyKey);
      if (there) return copy(there);
      tasks.set(task.id, copy(task));
      return copy(task);
    },
    async byKey(workspace, kind, key) { const found = byKey(workspace, kind, key); return found && copy(found); },
    async get(id, queue) {
      const found = tasks.get(id);
      return found && (queue === undefined || found.queue === queue) ? copy(found) : undefined;
    },
    async list({ workspace, actor, queue, states, before, limit }) {
      return [...tasks.values()].filter((task) => (!workspace || task.workspace === workspace) && (!actor || task.actor.id === actor)
        && (!queue || task.queue === queue) && (!states || states.includes(task.state)) && (before === undefined || task.createdAt < before))
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async waiting(queue, workspace) {
      return [...tasks.values()].filter((task) => task.queue === queue && waitingStates.includes(task.state) && (!workspace || task.workspace === workspace)).length;
    },
    async ahead(task, at, share) {
      const counts = new Map<string, TaskPositionCounts>();
      for (const entry of tasks.values()) {
        if (entry.queue !== task.queue) continue;
        const live = entry.state === "running" && (entry.leaseUntil ?? 0) >= at;
        const due = entry.state === "running" ? !live : waitingStates.includes(entry.state) && entry.runAfter <= at;
        if (!live && !due) continue;
        const group = counts.get(entry.workspace) ?? { workspace: entry.workspace, live: 0, pending: 0, earlier: 0 };
        if (live) group.live++;
        else {
          group.pending++;
          if (order(entry, task) < 0) group.earlier++;
        }
        counts.set(entry.workspace, group);
      }
      return positionFromCounts(task.workspace, share, [...counts.values()]);
    },
    async due(queue, now, limit, saturated = []) {
      const excluded = new Set(saturated);
      return [...tasks.values()].filter((task) => task.queue === queue && !excluded.has(task.workspace)
        && ((waitingStates.includes(task.state) && task.runAfter <= now) || (task.state === "running" && (task.leaseUntil ?? 0) < now)))
        .sort(order).slice(0, limit).map(copy);
    },
    async running(queue, now, inspect) {
      const counts: Record<string, number> = {};
      for (const task of tasks.values()) {
        if (task.queue !== queue || task.state !== "running" || (task.leaseUntil ?? 0) < now) continue;
        inspect?.(copy(task));
        counts[task.workspace] = (counts[task.workspace] ?? 0) + 1;
      }
      return counts;
    },
    async take(id, owner, now, leaseUntil) {
      const task = tasks.get(id);
      if (!task) return;
      Object.assign(task, { state: "running", attempts: task.attempts + 1, leaseOwner: owner, leaseUntil, startedAt: task.startedAt ?? now, waitingFor: undefined });
    },
    async releaseHeld(owner, at) {
      let released = 0;
      for (const task of tasks.values()) {
        if (task.state !== "running" || !task.leaseOwner?.startsWith(owner)) continue;
        Object.assign(task, { leaseOwner: `released:${task.leaseOwner}`, leaseUntil: at - 1 });
        released += 1;
      }
      return released;
    },
    async renew(id, owner, leaseUntil) {
      const task = tasks.get(id);
      if (!task || task.state !== "running" || task.leaseOwner !== owner) return { held: false, cancelRequested: Boolean(task?.cancelRequested) };
      task.leaseUntil = leaseUntil;
      return { held: true, cancelRequested: task.cancelRequested };
    },
    async saveCheckpoint(id, owner, now, value) {
      const task = tasks.get(id);
      if (!task || task.state !== "running" || task.leaseOwner !== owner || (task.leaseUntil ?? 0) < now || task.cancelRequested) return false;
      task.checkpoint = structuredClone(value);
      return true;
    },
    async finish(id, owner, { state, output, error, at }) {
      const task = tasks.get(id);
      if (!task || task.state !== "running" || task.leaseOwner !== owner) return false;
      Object.assign(task, { state, output, error, endedAt: at, leaseOwner: undefined, leaseUntil: undefined, waitingFor: undefined });
      return true;
    },
    async reschedule(id, owner, { state, runAfter, error, waitingFor }) {
      const task = tasks.get(id);
      if (!task || task.state !== "running" || task.leaseOwner !== owner) return false;
      Object.assign(task, { state, runAfter, error, waitingFor, leaseOwner: undefined, leaseUntil: undefined });
      return true;
    },
    async cancel(id, at) {
      const task = tasks.get(id);
      if (!task) return undefined;
      if (waitingStates.includes(task.state)) Object.assign(task, { state: "cancelled", endedAt: at, waitingFor: undefined });
      else if (task.state === "running") task.cancelRequested = true;
      return copy(task);
    },
    async wake(id, at) {
      const task = tasks.get(id);
      if (!task || task.state !== "waiting") return false;
      task.runAfter = at;
      return true;
    },
    async retry(id, at) {
      const task = tasks.get(id);
      if (!task) return undefined;
      if (task.state === "failed" || task.state === "cancelled") {
        Object.assign(task, { state: "queued", attempts: 0, runAfter: at, error: undefined, endedAt: undefined, cancelRequested: false });
      }
      return copy(task);
    },
    async purge(endedBefore) {
      for (const [id, task] of tasks) if (task.endedAt !== undefined && task.endedAt < endedBefore) tasks.delete(id);
    },
    async counts() {
      const counts = new Map<string, { queue: string; state: TaskState; count: number }>();
      for (const task of tasks.values()) {
        const key = `${task.queue}\u0000${task.state}`;
        counts.set(key, { queue: task.queue, state: task.state, count: (counts.get(key)?.count ?? 0) + 1 });
      }
      return [...counts.values()].sort((left, right) => left.queue.localeCompare(right.queue) || left.state.localeCompare(right.state));
    },
    async atomically(change) {
      const before = structuredClone(tasks);
      try { return await change(store); } catch (error) { tasks = before; throw error; }
    },
  };
  return store;
}
