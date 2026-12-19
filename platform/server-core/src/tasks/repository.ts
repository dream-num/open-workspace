import type { ActTargets, TaskReach } from "../agent-grants.ts";
import type { ErrorGuidance } from "@open-workspace/core/errors";
import type { Scope } from "@open-workspace/core/api";
import type { Actor } from "@open-workspace/core/context";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { TaskPriority, TaskState } from "@open-workspace/core/task";

/*
 * Where tasks are kept (decision 0021): in the workspace database, both kinds, so the light tier needs no queue
 * service. Several processes share the queues by leases: a process takes a task until a time, renews the lease
 * while it works, and a task whose lease ran out is taken again by whoever comes next, so a restart loses nothing.
 *
 * The repository joins a transaction it is called in, whichever repository began it: a module that enqueues a
 * task while it changes its own data commits both or neither.
 */

export interface TaskRecord {
  id: string;
  workspace: string;
  kind: string;
  queue: string;
  priority: TaskPriority;
  state: TaskState;
  input: unknown;
  /** Private recovery data, retained with the task across attempts. */
  checkpoint?: unknown;
  output?: unknown;
  error?: { code: string; message: string } & ErrorGuidance;
  attempts: number;
  maxAttempts: number;
  /** Not to be taken before this time. */
  runAfter: number;
  leaseUntil?: number;
  leaseOwner?: string;
  /** Unique for the kind in the organization: asking again with it answers the task asked for first. */
  idempotencyKey?: string;
  actor: Actor & { reach?: TaskReach; rootTask?: string; bindings?: ActTargets[] };
  /** The display context when the task was queued. Older tasks use the product defaults. */
  localization?: LocalizationContext;
  /** What the actor could do when they asked; the worker asks again whether they still belong before it runs. */
  scopes: Scope[];
  requestId: string;
  correlationId: string;
  waitingFor?: string;
  cancelRequested: boolean;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** The grant of the app that asked for it for the actor: taken back, the task stops at its next attempt (AT-13). */
  grantId?: string;
}

export interface TaskFilter {
  workspace?: string;
  actor?: string;
  queue?: string;
  states?: TaskState[];
  /** Only tasks made before this time, for the next page. */
  before?: number;
  limit: number;
}

/** One organization's eligible work at a single queue read. No task input or actor leaves the store. */
export interface TaskPositionCounts { workspace: string; live: number; pending: number; earlier: number }
export interface TaskEnd { state: "done" | "failed" | "cancelled"; output?: unknown; error?: TaskRecord["error"]; at: number }

/** Rank by available organization slots, then by the queue's usual priority, creation time and ID. */
export function positionFromCounts(workspace: string, share: number, counts: TaskPositionCounts[]) {
  const own = counts.find(row => row.workspace === workspace);
  if (!own) return 0;
  const round = Math.floor((own.live + own.earlier) / share);
  let position = 0;
  for (const { live, pending, earlier } of counts) {
    const previousSlots = Math.max(0, round * share - live);
    const throughThisRound = Math.max(0, (round + 1) * share - live);
    position += Math.min(pending, previousSlots);
    position += Math.max(0, Math.min(earlier, throughThisRound) - previousSlots);
  }
  return position;
}

export interface TaskRepository {
  /** Adds a task. When the organization has one of its kind with its idempotency key, answers that one instead. */
  add(task: TaskRecord): Promise<TaskRecord>;
  /** One admission lock, insert and quota snapshot for idempotent deliveries in one queue.
   * Returns the counts for workspaces with new records. Replays consume no new capacity. */
  addDeliveries?(queue: string, records: readonly TaskRecord[]): Promise<{ total: number; largest: number; inserted: number } | undefined>;
  /** Requeue only failed keys while holding the same queue and admission locks as the page insert. */
  retryFailedKeys?(queue: string, workspace: string, kind: string, keys: string[], at: number): Promise<number>;
  /** A lookup inside a queue transaction must only reach that queue. */
  get(id: string, queue?: string): Promise<TaskRecord | undefined>;
  byKey(workspace: string, kind: string, key: string): Promise<TaskRecord | undefined>;
  /** Newest first. */
  list(filter: TaskFilter): Promise<TaskRecord[]>;
  /** How many of a queue's tasks wait their turn (queued, waiting or retrying), in all or of one organization. */
  waiting(queue: string, workspace?: string): Promise<number>;
  /** Count every waiting task for admission and rank only those due at the new task's start time. */
  admission?(task: TaskRecord, at: number, organizationShare: number): Promise<{ total: number; own: number; position: number }>;
  /** Snapshot of due work ahead, using each organization's share and its leases at the requested time. */
  ahead(task: TaskRecord, at: number, organizationShare: number): Promise<number>;
  /** A poll can skip empty queues. The worker still rechecks leases and shares when claiming work. */
  dueQueues?(queues: readonly string[], now: number): Promise<ReadonlySet<string>>;
  /**
   * Tasks of a queue that may be taken at `now`, in the order they are due: interactive before batch, then oldest
   * first. That is a task waiting its turn whose time has come, and a running one whose lease ran out.
   */
  due(queue: string, now: number, limit: number, saturated?: readonly string[]): Promise<TaskRecord[]>;
  /** Under the scheduler lock, after running() fenced expired leases, select and grant the last free slot together. */
  takeNext?(queue: string, now: number, saturated: readonly string[], owner: string, leaseUntil: number): Promise<TaskRecord | undefined>;
  /** How many of a queue's tasks run now, under a lease that holds, by organization. */
  running(queue: string, now: number, inspect?: (lease: TaskRecord) => void): Promise<Record<string, number>>;
  /** Takes a task for `owner`: running, one more attempt, the lease until `leaseUntil`. */
  take(id: string, owner: string, now: number, leaseUntil: number, queue?: string): Promise<void>;
  /** Grant a set of distinct leases selected in the same scheduling transaction. */
  takeMany?(leases: readonly { id: string; owner: string }[], now: number, leaseUntil: number, queue?: string): Promise<void>;
  /** Extends a lease the owner still holds. Answers whether it holds, and whether someone asked the task to stop. */
  /** Writes recovery data only while this lease is current and cancellation has not been requested. */
  saveCheckpoint(id: string, owner: string, now: number, value: unknown): Promise<boolean>;
  renew(id: string, owner: string, leaseUntil: number): Promise<{ held: boolean; cancelRequested: boolean }>;
  /** Ends a task its owner holds. */
  finish(id: string, owner: string, end: TaskEnd): Promise<boolean>;
  /** Return the row for completion hooks only if the same owner still held the lease. */
  finishAndGet?(id: string, owner: string, end: TaskEnd, queue?: string): Promise<TaskRecord | undefined>;
  /** Return results in input order. A stale lease leaves its slot empty even if a newer owner finished the same ID. */
  completeMany?(queue: string, entries: readonly { id: string; owner: string; output?: unknown }[], at: number): Promise<(TaskRecord | undefined)[]>;
  /** Gives a task its owner holds back to the queue, for later. */
  reschedule(id: string, owner: string, next: { state: "queued" | "waiting" | "retrying"; runAfter: number; error?: TaskRecord["error"]; waitingFor?: string }): Promise<boolean>;
  /**
   * Gives back every running task whose lease owner starts with `owner`, a machine's prefix (`<node>/`), as if its
   * lease had run out at `at`: the next worker takes it, and the machine that held it can neither renew nor finish it.
   * A machine removed from the cluster loses its tasks this way (N2, CL-04). Answers how many.
   */
  releaseHeld(owner: string, at: number): Promise<number>;
  /** Cancels a task that is not running, at once; asks a running one to stop. Answers the task as it is after. */
  cancel(id: string, at: number): Promise<TaskRecord | undefined>;
  /**
   * Makes a waiting task due at `at`: what it waited for, a decision on a request, has arrived (AP3). Answers whether
   * it was waiting; a task in any other state stays as it is.
   */
  wake(id: string, at: number): Promise<boolean>;
  /** Puts a failed or cancelled task back in its queue, with its attempts counted afresh. */
  retry(id: string, at: number): Promise<TaskRecord | undefined>;
  /** Forgets tasks that ended before a time. */
  purge(endedBefore: number): Promise<void>;
  /** How many tasks each queue has in each state. */
  counts(): Promise<{ queue: string; state: TaskState; count: number }[]>;
  /** A named queue bounds standalone scheduling, admission and completion. Unscoped changes cover the whole store. */
  inQueue?<T>(queue: string, change: (store: TaskRepository) => Promise<T>): Promise<T>;
  atomically<T>(change: (store: TaskRepository) => Promise<T>): Promise<T>;
}
