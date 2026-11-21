/*
 * Tasks: work that runs apart from the request that asked for it (decision 0016, decision 0021). A task waits in
 * a queue, runs in the worker, and has a state a person can follow from the moment it is asked for until it ends.
 */

/**
 * Where a task stands. `queued`: waiting its turn, with its position. `running`: being done now. `waiting`: the
 * service it needs is out of reach or asked to be left alone for a while, and the task goes on by itself when it
 * answers again. `retrying`: an attempt failed and another is due. `done`, `failed` and `cancelled` are the ends.
 */
export const taskStates = ["queued", "running", "waiting", "retrying", "done", "failed", "cancelled"] as const;
export type TaskState = (typeof taskStates)[number];
export const finished = (state: TaskState) => state === "done" || state === "failed" || state === "cancelled";

/** Work a person waits for on a page goes before work nobody is watching. */
export type TaskPriority = "interactive" | "batch";

/** A task as its owner, or the organization's administrators, see it. */
export interface TaskView {
  id: string;
  /** What it does: `<module>.<noun>.<verb>`, as a capability's id. */
  kind: string;
  queue: string;
  workspace: string;
  state: TaskState;
  priority: TaskPriority;
  /** While queued: how many tasks of its queue go before it, from 0. */
  position?: number;
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** When it is tried next, while it is waiting or retrying. */
  runAfter?: number;
  /** What it is waiting for, in words, while it is waiting. */
  waitingFor?: string;
  /** Asked to stop, while it is still running. */
  cancelRequested?: boolean;
  /** Who asked for it. */
  actor: { id: string; name: string; kind: string };
  output?: unknown;
  error?: { code: string; message: string };
}

/** What a capability that runs as a task answers with at once: the task to follow. */
export interface TaskHandle {
  task: string;
  state: TaskState;
  position?: number;
}
