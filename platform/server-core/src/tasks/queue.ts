import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { collectPage } from "./pages.ts";
export { collectPage } from "./pages.ts";
import type { Scope } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { finished, type TaskHandle, type TaskPriority, type TaskState, type TaskView } from "@open-workspace/core/task";
import { admittedReach, approval, boundTargets, itemCeiling, missingGrant, receiptRoot, taskAuthorityLost, taskPrincipal, withinTask, type GrantContext, type TaskReach } from "../agent-grants.ts";
import { agentCall } from "../agents.ts";
import { Unrecorded } from "../audit.ts";
import { productLocalization, subjectOf, type LocalizationResolver } from "../localization.ts";
import { token, turnedOffReason } from "../module.ts";
import type { TaskFilter, TaskRecord, TaskRepository } from "./repository.ts";

/*
 * Tasks and their queues (W14, decisions 0016 and 0021). A module defines the kinds of task it runs and the queue
 * each waits in; anyone with the `TASKS` service enqueues one, and the worker runs it apart from the request:
 *
 * - A queue has a concurrency, a rate, a timeout for one attempt, a length past which new work is refused, a
 *   share past which one organization's tasks wait while another's run, a quota of waiting tasks per
 *   organization, and a circuit breaker that stops taking work while the service behind it is out of reach.
 * - Interactive work goes before batch work. A failed attempt is tried again after a growing pause with jitter;
 *   a refusal that trying again cannot change fails at once. A service that says when to come back
 *   (`Retry-After`) is left alone until then, and the task says it is waiting for it.
 * - A task runs as the one who asked for it, and only while they still belong to the organization: the worker
 *   asks again before each attempt. It can be cancelled while it waits and asked to stop while it runs.
 * - Leases make a restart lose nothing, and let several processes share the queues.
 */

export interface QueueDefinition {
  name: string;
  /** How many of its tasks one process runs at once. */
  concurrency: number;
  /** A shared API may reduce new leases for this queue under database pressure. */
  sharesDatabase?: boolean;
  /** Concurrent leases during foreground SQLite activity. Shared queues default to one. */
  foregroundConcurrency?: number;
  /** Independent internal tasks can commit their successful leases together. */
  pageCompletions?: boolean;
  /** Limit how much of a workspace's share a background admission may occupy. */
  backgroundShare?: number;
  /** At most one live lease per workspace and key, including leases held by other workers. */
  serialKey?(kind: string, input: unknown): string | undefined;
  /** At most this many of its tasks start in a minute, in one process. */
  perMinute?: number;
  /** How long one attempt may take. */
  timeoutMs: number;
  /** The most tasks that may wait their turn. Past it, new work is refused rather than slowing everyone. */
  maxWaiting: number;
  /** The most tasks one organization may have waiting. */
  maxWaitingPerOrganization: number;
  /** The most tasks of one organization that run at once, so that one organization cannot take the whole queue. */
  organizationShare: number;
  /** Optional dynamic per-organization concurrency resolver (e.g. `copilot.agentWakeConcurrency`, K.7). */
  organizationShareFor?(workspace: string): Promise<number> | number;
  /** After this many failures in a row that say the service is out of reach, the queue rests for `cooldownMs`. */
  breaker?: { failures: number; cooldownMs: number };
}

export interface TaskRun {
  task: TaskView;
  /** Recovery data left by a previous attempt. Kept out of the public task. */
  checkpoint?: unknown;
  /** Reads the committed checkpoint after a surrounding transaction has settled. */
  readCheckpoint(): Promise<unknown>;
  saveCheckpoint(value: unknown): Promise<void>;
  /** The context it runs in: the one who asked, as they are now. */
  context: ExecutionContext;
  /** Aborted when the attempt times out or someone asks the task to stop. */
  signal: AbortSignal;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface TaskKind<Input = any, Output = unknown> {
  /** `<module>.<noun>.<verb>`, as a capability's id. */
  kind: string;
  queue: string;
  description: string;
  /** How many attempts it gets before it fails. Default 5. */
  maxAttempts?: number;
  /** Explicitly retryable service refusals may wait beyond the usual attempt limit. */
  waitForService?: boolean;
  run(input: Input, run: TaskRun): Promise<Output>;
}

/** Thrown by a task when the service it needs is out of reach or asked to be left alone: it waits, and goes on by itself. */
export class RetryLater extends Error {
  readonly afterMs: number;
  /** The service is out of reach, as opposed to busy: counted by the queue's circuit breaker. */
  readonly unavailable: boolean;
  constructor(message: string, afterMs: number, options: { unavailable?: boolean } = {}) {
    super(message);
    this.name = "RetryLater";
    this.afterMs = afterMs;
    this.unavailable = options.unavailable ?? false;
  }
}

/** What a task says it waits for, which names the request: the request service finds the task a decision missed by it. */
export const waitingForRequest = (id: string) => `A decision on request ${id}.`;

/** The waiting request a refusal carries in `detail.request` (AGP-034), when it carries one. */
function waitsFor(refusal: { code: string; detail?: unknown }): { id: string; expiresAt?: number } | undefined {
  const request = refusal.code === "forbidden" && refusal.detail && typeof refusal.detail === "object" ? (refusal.detail as { request?: { id?: unknown; state?: unknown; expiresAt?: unknown } }).request : undefined;
  return request && typeof request.id === "string" && request.state === "waiting"
    ? { id: request.id, ...(typeof request.expiresAt === "number" ? { expiresAt: request.expiresAt } : {}) } : undefined;
}

/** Refusals that another attempt cannot change. */
const final = new Set<ErrorCode>(["invalid_input", "unauthenticated", "forbidden", "not_found", "conflict", "precondition_failed", "unsupported", "not_enabled", "not_configured"]);

// A refused admission rolled back. Only an explicitly idempotent handoff may
// keep its durable parent waiting beyond the normal retry limit.
class CapacityWait extends WorkspaceError {}

export interface EnqueueOptions {
  /** The task's id, for a caller that must name the task before it exists, as a callback made for it does. */
  id?: string;
  /** The executing task asking for this work. Its descendants share its root receipt. */
  parent?: string;
  priority?: TaskPriority;
  /** Asking again with the same key answers the task asked for first. */
  idempotencyKey?: string;
  /** Revisit this handoff if the target queue is full. Requires an idempotency key. */
  waitForCapacity?: boolean;
  maxAttempts?: number;
  /** Not before this time. */
  runAfter?: number;
  /** Park the original principal's task until its owning module signals that the source is ready. */
  waitingFor?: string;
  /**
   * Internal to the module that queued the earlier task, never taken from a caller's input: an earlier task of the
   * same organization and kind, the module's own, whose principal this one runs as: its actor with the reach it was
   * admitted to, its scopes and the grant of the app it came through. For work that goes on after a wait, where
   * whoever ends the wait is not whom the work is for: work an app started stays the app's (requirements for agent
   * permissions, section 13, item 3). The caller's context is then used only for the organization, or for all of it
   * when the earlier task is no longer kept. Passing a completed receipt instead of its id requires that receipt
   * to still name the same task input, actor and completed result; a missing or changed receipt is refused.
   */
  like?: string | Pick<TaskView, "id" | "actor" | "output">;
}

export interface QueueStats {
  queue: QueueDefinition;
  counts: Partial<Record<TaskState, number>>;
  /** Running in this process now. */
  runningHere: number;
  /** While the circuit breaker rests the queue: until when. */
  restingUntil?: number;
}

interface TaskDelivery {
  input: { event: string; subscriber: string };
  context: ExecutionContext;
  key: string;
}

export interface Tasks {
  enqueueDeliveries?(kind: string, deliveries: readonly TaskDelivery[]): Promise<void>;
  /** Only flag current-state reads as refreshes. An identical task awaiting its first lease can serve several triggers. */
  enqueuePage?(kind: string, entries: readonly { input: unknown; key: string; refresh?: boolean; trace?: Pick<ExecutionContext, "requestId" | "correlationId"> }[], caller: ExecutionContext, priority: "interactive" | "batch"): Promise<void>;
  registerAgentCheck(check: (context: ExecutionContext, reach: TaskReach) => Promise<void>): void;
  defineQueue(queue: QueueDefinition): void;
  define(kind: TaskKind): void;
  /** Adds a task to its queue, as the context's actor. Refused when the queue or the organization's share of it is full. */
  enqueue(kind: string, input: unknown, context: ExecutionContext, options?: EnqueueOptions): Promise<TaskView>;
  get(id: string): Promise<TaskView | undefined>;
  /** A completion receipt for the owning module's exact input. Waiting work needs no queue-position lookup. */
  completed(id: string, workspace: string, kind: string, input: unknown): Promise<TaskView | undefined>;
  /** The original input of a person's refused task, for its owning module to settle the exact private resource. */
  refusedInput(id: string, workspace: string, kind: string): Promise<unknown>;
  /** An owning module can authorize access to a private result, for its original principal only. */
  ownedTask(id: string, caller: ExecutionContext, required?: Scope): Promise<{ kind: string; state: TaskView["state"]; checkpoint: unknown } | undefined>;
  list(filter: TaskFilter): Promise<TaskView[]>;
  /** Cancels a waiting task at once; a running one is asked to stop and ends cancelled when it does. */
  cancel(id: string): Promise<TaskView | undefined>;
  /** Puts a failed or cancelled task back in its queue. */
  retry(id: string): Promise<TaskView | undefined>;
  /** Lets a task that waits for a decision go on now (AP3). Answers whether it was waiting. */
  wake(id: string, expectedReason?: string): Promise<boolean>;
  stats(): Promise<QueueStats[]>;
  /** One pass of the worker: takes what the queues let it and starts it. */
  tick(): Promise<void>;
  /** Resolves once every task this process started has ended. */
  idle(): Promise<void>;
  /** Starts the worker's passes every `intervalMs`, and one at once after something is enqueued. */
  start(intervalMs?: number): void;
  stop(): Promise<void>;
  /**
   * Stops taking tasks, lets those in hand finish for `graceMs`, then gives back the leases of the ones still running,
   * so that another worker takes them at once rather than after their lease runs out, and stops them here (N5).
   * Answers how many it gave back.
   */
  drain(graceMs: number): Promise<number>;
}

export const TASKS = token<Tasks>("workspace.tasks", "tasks and their queues");

export interface TaskOptions {
  repository: TaskRepository;
  /** Only embedded workers share the interactive connection pool. */
  databasePool?(): { max: number; open: number; idle: number; waiting: number } | undefined;
  foreground?(): boolean;
  localize?: LocalizationResolver;
  /**
   * The context a task runs in now, or `undefined` when its actor no longer belongs to the organization (or is
   * suspended there). Default: the context the task was asked for in. `reach` is what the task was admitted with, such
   * as the terminal trust it came with, which is read again rather than restored.
   */
  contextOf?(task: TaskRecord, reach?: TaskReach): Promise<ExecutionContext | undefined>;
  /**
   * The modules the organization turned off. A task of one, by its kind's first part, stops at its next attempt
   * (EXT-11, AT-29).
   */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  now?(): number;
  /** How long a lease lasts; it is renewed at a third of that while the task runs. */
  leaseMs?: number;
  /**
   * What the leases this process takes start with: a machine of a cluster gives its node id and a slash, so that the
   * tasks it holds are given back when it is removed (TaskRepository.releaseHeld, N2).
   */
  leasePrefix?: string;
  /** Told when a task ends, for logs and tests. */
  onEnded?(task: TaskView): void;
  /**
   * Called inside the transaction that ends a task, so that what it keeps is kept with the end or not at all: the
   * event that tells whoever asked for the task (AGF-005).
   */
  ending?(task: TaskRecord): Promise<void>;
  /**
   * Where a request a task waits for stands (AP3): asked once the task is waiting, so that a decision made while its
   * step was being refused does not leave it waiting, and again before the task is run after waiting. While the
   * request waits the task waits on without running; approved, it runs; ended otherwise, it fails with `message`.
   * `undefined` when the request is not known any more: the task runs, and its step finds out.
   */
  asked?(request: string): Promise<{ state: string; expiresAt?: number; message?: string } | undefined>;
}

/** A pause that grows with each attempt, with jitter so that retries do not arrive together: 1 s, 2 s, 4 s … up to 5 min. */
export const backoff = (attempt: number, random = Math.random) => Math.round(Math.min(300_000, 1000 * 2 ** Math.max(0, attempt - 1)) * (0.5 + random() / 2));

// A signal-only wait has no public retry date.
const untilSignalled = Number.MAX_SAFE_INTEGER;

function completedFor(task: TaskRecord | undefined, workspace: string, kind: string, input: unknown): task is TaskRecord {
  return task?.state === "done" && task.workspace === workspace && task.kind === kind && isDeepStrictEqual(task.input, input);
}

export function viewOf(task: TaskRecord, position?: number): TaskView {
  return {
    id: task.id, kind: task.kind, queue: task.queue, workspace: task.workspace, state: task.state, priority: task.priority,
    ...(position !== undefined ? { position } : {}), attempts: task.attempts, maxAttempts: task.maxAttempts, createdAt: task.createdAt,
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}), ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...((task.state === "waiting" || task.state === "retrying") && task.runAfter !== untilSignalled ? { runAfter: task.runAfter } : {}),
    ...(task.waitingFor ? { waitingFor: task.waitingFor } : {}), ...(task.cancelRequested && task.state === "running" ? { cancelRequested: true } : {}),
    actor: { id: task.actor.id, name: task.actor.name, kind: task.actor.kind },
    ...(task.output !== undefined ? { output: task.output } : {}), ...(task.error ? { error: task.error } : {}),
  };
}

export const handleOf = (task: TaskView): TaskHandle => ({ task: task.id, state: task.state, ...(task.position !== undefined ? { position: task.position } : {}) });

export function createTasks(options: TaskOptions): Tasks {
  const { repository } = options;
  function inQueue<T>(queue: string, change: (store: TaskRepository) => Promise<T>) {
    return repository.inQueue ? repository.inQueue(queue, change) : repository.atomically(change);
  }
  const now = options.now ?? Date.now;
  const leaseMs = options.leaseMs ?? 30_000;
  const worker = `${options.leasePrefix ?? ""}${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const queues = new Map<string, QueueDefinition>();
  const kinds = new Map<string, TaskKind>();
  const runningHere = new Map<string, number>();
  const localShares = new Map<string, Map<string, number>>();
  const started = new Map<string, number[]>();
  const breakers = new Map<string, { failures: number; restingUntil?: number }>();
  const inFlight = new Set<Promise<void>>();
  /** How to stop each attempt running here, as if its lease were lost: a draining worker gave it back. */
  const handBack = new Set<() => void>();
  let draining: "waiting" | "releasing" | undefined;
  let timer: NodeJS.Timeout | undefined;
  let passing: Promise<void> | undefined;
  let pending = new Set<string>();

  let agentCheck: ((context: ExecutionContext, reach: TaskReach) => Promise<void>) | undefined;
  const resolveContext = options.contextOf ?? (async (task: TaskRecord): Promise<ExecutionContext> => ({
    workspace: task.workspace, actor: task.actor, scopes: task.scopes, channel: "automation", requestId: task.requestId, correlationId: task.correlationId,
  }));

  async function contextOf(task: TaskRecord, recheck = true): Promise<GrantContext | undefined> {
    const { reach, rootTask, bindings, ...actor } = task.actor;
    const current = await resolveContext({ ...task, actor }, reach);
    if (!current) return undefined;
    if (current.actor.id !== actor.id || current.actor.kind !== actor.kind || current.actor.agent?.id !== actor.agent?.id
      || current.workspace !== task.workspace || current.delegation?.grant !== task.grantId) throw taskAuthorityLost(actor.kind);
    const root = rootTask ? await repository.get(rootTask) : task;
    if (rootTask && (!root?.actor.reach || root.workspace !== task.workspace || root.grantId !== task.grantId
      || root.actor.id !== actor.id || root.actor.kind !== actor.kind)) throw taskAuthorityLost(actor.kind);
    const context: GrantContext = { ...current, taskId: task.id, [boundTargets]: bindings,
      [receiptRoot]: root?.actor.reach && { id: root.id, reach: root.actor.reach, descendant: rootTask !== undefined }, scopes: task.scopes.filter(scope => current.scopes.includes(scope)), ...(reach ? { [itemCeiling]: reach.items } : {}), [admittedReach]: reach, ...(reach?.confirmedInput && { [approval]: reach.confirmedInput }) };
    if (reach && recheck) {
      if (!agentCheck) throw taskAuthorityLost(actor.kind);
      await agentCheck(context, reach);
    }
    return context;
  }

  async function view(task: TaskRecord) {
    if (task.state !== "queued") return viewOf(task);
    const share = Math.max(1, queues.get(task.queue)?.organizationShare ?? Number.MAX_SAFE_INTEGER);
    return viewOf(task, await repository.ahead(task, Math.max(now(), task.runAfter), share));
  }

  function breaker(queue: string) {
    let state = breakers.get(queue);
    if (!state) breakers.set(queue, state = { failures: 0 });
    return state;
  }

  const complete = collectPage<{ task: TaskRecord; output?: unknown }, TaskRecord | undefined>(32, async (queue, page) => {
    const at = now();
    return inQueue(queue, async store => {
      const finished = await store.completeMany!(queue, page.map(({ task, output }) => ({ id: task.id, owner: task.leaseOwner!, output })), at);
      for (const task of finished) if (task) await options.ending?.(task);
      return finished;
    });
  });

  async function end(task: TaskRecord, state: "done" | "failed" | "cancelled", detail: { output?: unknown; error?: TaskRecord["error"] } = {}) {
    if (state === "done" && task.actor.kind === "system" && repository.completeMany && queues.get(task.queue)?.pageCompletions) {
      const ended = await complete(task.queue, { task, output: detail.output });
      if (ended) options.onEnded?.(viewOf(ended));
      return;
    }
    const ended = await inQueue(task.queue, async (store) => {
      const result = { state, ...detail, at: now() };
      let after: TaskRecord | undefined;
      if (store.finishAndGet) after = await store.finishAndGet(task.id, task.leaseOwner!, result, task.queue);
      else if (await store.finish(task.id, task.leaseOwner!, result)) after = await store.get(task.id);
      if (after) await options.ending?.(after);
      return after;
    });
    if (ended) options.onEnded?.(viewOf(ended));
  }

  async function attempt(task: TaskRecord) {
    const queue = queues.get(task.queue)!;
    const kind = kinds.get(task.kind);
    if (task.cancelRequested) return end(task, "cancelled");
    if (!kind) {
      // Another process, with the module that does it, can take it; this one gives it back for a while.
      await repository.reschedule(task.id, task.leaseOwner!, { state: "waiting", runAfter: now() + 60_000, waitingFor: "a worker that has the module that does it" });
      return;
    }
    const module = task.kind.split(".")[0];
    if ((await options.modulesOff?.(task.workspace))?.has(module)) return end(task, "failed", { error: new WorkspaceError("not_enabled", turnedOffReason(module)).toBody() });
    if (await settledByRequest(task)) return;
    // A context that cannot be made says why, as a refusal: the grant of the app that asked was taken back, say.
    const context = await contextOf(task).catch((error: unknown) => isWorkspaceError(error) ? error : undefined);
    // Access checks can outlast the grace period. The replacement may already own this attempt's work.
    if (draining === "releasing") return;
    if (isWorkspaceError(context)) {
      const body = context.toBody();
      if (task.grantId && body.code === "forbidden" && !body.detail) body.detail = { resolution: task.actor.kind === "service" ? "ask_admin" : "approve_yourself" };
      return end(task, "failed", { error: body });
    }
    if (!context) return end(task, "failed", { error: { code: "forbidden", message: "Whoever asked for it no longer belongs to the organization.", detail: { resolution: "ask_admin" } } });

    const controller = new AbortController();
    let why: "timeout" | "cancelled" | "lost" | undefined;
    const stop = (reason: typeof why) => { if (!why) { why = reason; controller.abort(new Error(reason)); } };
    const timeout = setTimeout(() => stop("timeout"), queue.timeoutMs);
    const heartbeat = setInterval(() => {
      void repository.renew(task.id, task.leaseOwner!, now() + leaseMs).then(({ held, cancelRequested }) => {
        if (!held) stop("lost");
        else if (cancelRequested) stop("cancelled");
      }, () => undefined);
    }, Math.max(50, Math.floor(leaseMs / 3)));
    const lost = () => stop("lost");
    handBack.add(lost);
    const aborted = new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    aborted.catch(() => undefined);
    try {
      const localization = task.localization ? Object.freeze(task.localization) : productLocalization;
      const run: TaskRun = {
        task: viewOf(task), context: { ...context, taskId: task.id, localization }, signal: controller.signal, checkpoint: task.checkpoint,
        readCheckpoint: async () => (await repository.get(task.id))?.checkpoint,
        async saveCheckpoint(value) {
          controller.signal.throwIfAborted();
          if (!await repository.saveCheckpoint(task.id, task.leaseOwner!, now(), value)) {
            throw new WorkspaceError("conflict", "This task attempt no longer holds its lease.");
          }
        },
      };
      const work = () => kind.run(task.input, run);
      const output = await Promise.race([agentCall(context) ? taskPrincipal.run(context, work) : work(), aborted]);
      breaker(task.queue).failures = 0;
      if (task.actor.reach && !await contextOf(task)) throw taskAuthorityLost(task.actor.kind);
      await end(task, "done", { output: output === undefined ? undefined : JSON.parse(JSON.stringify(output)) });
    } catch (error) {
      if (why === "lost") return;
      // A cooperative capability can observe a cancellation in the store and stop before the next lease heartbeat.
      if (why === "cancelled" || (await repository.get(task.id))?.cancelRequested) return end(task, "cancelled");
      await failed(task, queue, error, why === "timeout");
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      handBack.delete(lost);
    }
  }

  /** A waiting task is due by itself a little after its request's stage ends, should a wake be lost. */
  const dueAfter = (expiresAt?: number) => Math.max(now(), expiresAt ?? now() + 7 * 86_400_000) + 60_000;

  /**
   * A task taken after it waited for a request: while the request still waits it goes back to waiting, without
   * running; once it ended otherwise than approved the task fails with that reason. Answers whether it was settled here.
   */
  async function settledByRequest(task: TaskRecord): Promise<boolean> {
    const waited = task.error ? waitsFor(task.error) : undefined;
    if (!waited || task.waitingFor !== waitingForRequest(waited.id) || !options.asked) return false;
    const answer = await options.asked(waited.id).catch(() => undefined);
    if (!answer || answer.state === "approved") return false;
    if (answer.state === "waiting") {
      await repository.reschedule(task.id, task.leaseOwner!, { state: "waiting", runAfter: dueAfter(answer.expiresAt), error: task.error, waitingFor: task.waitingFor });
      return true;
    }
    const detail = task.error!.detail as { request: object };
    await end(task, "failed", { error: { ...task.error!, message: answer.message ?? task.error!.message, retryable: false, detail: { ...detail, request: { ...detail.request, state: answer.state, expiresAt: undefined } } as never } });
    return true;
  }

  async function failed(task: TaskRecord, queue: QueueDefinition, error: unknown, timedOut: boolean) {
    const message = timedOut ? `It took longer than ${queue.timeoutMs / 1000} seconds.` : error instanceof Error ? error.message : String(error);
    const code: ErrorCode = timedOut ? "unavailable" : error instanceof RetryLater ? (error.unavailable ? "unavailable" : "rate_limited") : isWorkspaceError(error) ? error.code : "internal";
    const refusal = !timedOut && isWorkspaceError(error) ? error.toBody() : { code, message };
    const unavailable = code === "unavailable";
    if (unavailable && queue.breaker) {
      const state = breaker(task.queue);
      state.failures += 1;
      if (state.failures >= queue.breaker.failures) state.restingUntil = now() + queue.breaker.cooldownMs;
    }
    // A step refused until someone decides a request (AGP-031, AGP-033): the task waits for the decision instead of
    // failing, and goes on when the request service wakes it. It is due by itself a little after the request's stage
    // ends, should a wake be lost. A request that ended is an ordinary refusal: the task fails with its reason.
    const asked = !timedOut ? waitsFor(refusal) : undefined;
    if (asked) {
      await repository.reschedule(task.id, task.leaseOwner!, { state: "waiting", runAfter: dueAfter(asked.expiresAt), error: refusal, waitingFor: waitingForRequest(asked.id) });
      const answer = await options.asked?.(asked.id).catch(() => undefined);
      if (answer && answer.state !== "waiting") await repository.wake(task.id, now());
      return;
    }
    // A change that was made and could not be recorded is not made a second time: the step ends as failed and says so.
    const capacityWait = !timedOut && error instanceof CapacityWait;
    const serviceWait = kinds.get(task.kind)?.waitForService && (unavailable || code === "rate_limited") && refusal.retryable === true;
    const exhausted = !capacityWait && !serviceWait && task.attempts >= task.maxAttempts;
    if (final.has(code) || (error instanceof Unrecorded && error.changed) || exhausted) return end(task, "failed", { error: refusal });
    if (error instanceof RetryLater || code === "rate_limited" || unavailable) {
      const pause = error instanceof RetryLater ? error.afterMs : refusal.retryAfter !== undefined ? refusal.retryAfter * 1000 : backoff(task.attempts);
      await repository.reschedule(task.id, task.leaseOwner!, { state: "waiting", runAfter: now() + pause, error: refusal, waitingFor: message });
      return;
    }
    await repository.reschedule(task.id, task.leaseOwner!, { state: "retrying", runAfter: now() + backoff(task.attempts), error: refusal });
  }

  async function pass(requested: ReadonlySet<string>) {
    if (draining) return;
    const candidates = requested.size > 1 && repository.dueQueues
      ? await repository.dueQueues([...requested], now()) : requested;
    for (const queue of queues.values()) {
      if (draining) return;
      if (!candidates.has(queue.name)) continue;
      const state = breaker(queue.name);
      if (state.restingUntil && state.restingUntil > now()) continue;
      if (state.restingUntil) { state.restingUntil = undefined; state.failures = 0; }
      const active = runningHere.get(queue.name) ?? 0;
      let free = queue.concurrency - active;
      if (queue.sharesDatabase && options.foreground?.()) {
        const limit = Math.min(queue.concurrency, queue.foregroundConcurrency ?? 1);
        free = limit - active;
      }
      const pool = queue.sharesDatabase && options.databasePool?.();
      if (pool) {
        // Event delivery and indexing borrow from the same foreground pool. Count their
        // outstanding leases together and reserve one turn for each other ready queue.
        // Under sustained pressure allow one per queue so a dependency cannot starve.
        const spare = pool.waiting ? 0 : pool.max - pool.open + pool.idle;
        let budget = Math.floor(spare / 2);
        for (const other of queues.values()) {
          if (!other.sharesDatabase || other === queue) continue;
          budget -= Math.max(runningHere.get(other.name) ?? 0, candidates.has(other.name) ? 1 : 0);
        }
        free = Math.min(free, Math.max(1, budget) - active);
      }
      if (queue.perMinute) {
        const recent = (started.get(queue.name) ?? []).filter((at) => at > now() - 60_000);
        started.set(queue.name, recent);
        free = Math.min(free, queue.perMinute - recent.length);
      }
      if (free <= 0 || queue.organizationShare <= 0) continue;
      const taken = await inQueue(queue.name, async (store) => {
        const at = now();
        const reserved = new Set<string>();
        const background = new Map<string, number>();
        function keyOf(task: TaskRecord) {
          const key = queue.serialKey?.(task.kind, task.input);
          return key === undefined ? undefined : JSON.stringify([task.workspace, key]);
        }
        function reserve(task: TaskRecord) {
          const key = keyOf(task);
          if (key !== undefined) reserved.add(key);
          if (task.priority === "batch") background.set(task.workspace, (background.get(task.workspace) ?? 0) + 1);
        }
        const inspect = queue.serialKey || queue.backgroundShare ? reserve : undefined;
        const running = await store.running(queue.name, at, inspect);
        const shareCache = new Map<string, number>();
        const shareFor = async (workspace: string): Promise<number> => {
          const cached = shareCache.get(workspace);
          if (cached !== undefined) return cached;
          const raw = queue.organizationShareFor ? await queue.organizationShareFor(workspace) : queue.organizationShare;
          const resolved = Math.max(1, Math.min(queue.concurrency, Number.isFinite(raw) ? Math.floor(raw) : queue.organizationShare));
          shareCache.set(workspace, resolved);
          return resolved;
        };
        const saturated = new Set<string>();
        for (const workspace of Object.keys(running)) {
          if (running[workspace] >= await shareFor(workspace)) saturated.add(workspace);
        }
        const chosen: TaskRecord[] = [];
        while (chosen.length < free) {
          const remaining = free - chosen.length;
          // Under pressure an embedded queue often gets exactly one slot.
          // Only a plain queue can decide eligibility from the saturated set.
          if (remaining === 1 && !inspect && !queue.organizationShareFor && store.takeNext) {
            const task = await store.takeNext(queue.name, at, [...saturated], `${worker}:${randomUUID()}`, at + leaseMs);
            if (task) chosen.push(task);
            break;
          }
          // Look beyond repeated originals without scanning an unbounded backlog.
          const limit = queue.serialKey ? Math.max(remaining, 32) : remaining;
          const due = await store.due(queue.name, at, limit, [...saturated]);
          if (!due.length) break;
          const leases: { id: string; owner: string }[] = [];
          for (const task of due) {
            if (chosen.length >= free) break;
            if (saturated.has(task.workspace)) continue;
            const key = keyOf(task);
            if (key !== undefined && reserved.has(key)) continue;
            const share = await shareFor(task.workspace);
            if (task.priority === "batch" && queue.backgroundShare && (background.get(task.workspace) ?? 0) >= queue.backgroundShare) {
              saturated.add(task.workspace);
              continue;
            }
            const owner = `${worker}:${randomUUID()}`;
            inspect?.(task);
            leases.push({ id: task.id, owner });
            running[task.workspace] = (running[task.workspace] ?? 0) + 1;
            if (running[task.workspace] >= share) saturated.add(task.workspace);
            chosen.push({ ...task, state: "running", attempts: task.attempts + 1, leaseOwner: owner, leaseUntil: at + leaseMs, startedAt: task.startedAt ?? at });
          }
          // Persist each page before looking past saturated organizations for more work.
          if (leases.length > 1 && store.takeMany) await store.takeMany(leases, at, at + leaseMs, queue.name);
          else for (const lease of leases) await store.take(lease.id, lease.owner, at, at + leaseMs, queue.name);
          if (due.length < limit || !leases.length) break;
        }
        return chosen;
      });
      for (const task of taken) {
        runningHere.set(queue.name, (runningHere.get(queue.name) ?? 0) + 1);
        let shares = localShares.get(queue.name);
        if (!shares) localShares.set(queue.name, shares = new Map());
        shares.set(task.workspace, (shares.get(task.workspace) ?? 0) + 1);
        // Only queues with a rate limit keep a rolling window of start times.
        started.get(queue.name)?.push(now());
        const work: Promise<void> = attempt(task).catch(() => undefined).finally(() => {
          runningHere.set(queue.name, (runningHere.get(queue.name) ?? 1) - 1);
          const left = shares.get(task.workspace)! - 1;
          if (left) shares.set(task.workspace, left);
          else shares.delete(task.workspace);
          inFlight.delete(work);
          // A slot came free: what waits for it need not wait for the next pass.
          if (timer) soon(queue.name);
        });
        inFlight.add(work);
      }
    }
  }

  async function runPending() {
    if (passing) return passing;
    if (!pending.size) return;
    const requested = pending;
    pending = new Set();
    passing = pass(requested).finally(() => { passing = undefined; });
    await passing;
    // A wake-up that fired during pass() left its queues for us. Otherwise yield to its scheduled turn.
    if (pending.size && !scheduled) await runPending();
  }

  // Full polls discover work from other processes, elapsed waits and expired leases.
  function requestAll() {
    for (const name of queues.keys()) pending.add(name);
  }

  function tick() {
    requestAll();
    return runPending();
  }

  // A wake-up asked for inside someone's transaction must not run in it: the work it starts is nobody's transaction.
  // It runs where the service was made, outside every request and transaction.
  const outside = AsyncResource.bind((work: () => void) => work());
  // One pass fills every free slot. A callback per enqueue or completion can monopolize the event loop on SQLite.
  let scheduled = false;
  const deferred = new Set<string>();
  let resume: ReturnType<typeof setTimeout> | undefined;
  function cancelDeferred() {
    clearTimeout(resume);
    resume = undefined;
    deferred.clear();
  }
  function soon(queue?: string, workspace?: string) {
    // A local completion always wakes this queue. A new task for an already
    // saturated organization cannot use a slot sooner. Keep full polls and
    // wake-ups for other organizations independent of this hint.
    if (queue && workspace) {
      const definition = queues.get(queue);
      if (definition && !definition.organizationShareFor
        && (localShares.get(queue)?.get(workspace) ?? 0) >= definition.organizationShare) return;
    }
    // Coalesce completion wakeups while the page is loading. A fixed timer
    // (never reset by new traffic) and the independent poll both guarantee progress.
    if (queue && queues.get(queue)?.sharesDatabase && options.foreground?.()) {
      deferred.add(queue);
      resume ??= setTimeout(() => {
        resume = undefined;
        for (const name of deferred) pending.add(name);
        deferred.clear();
        if (timer) outside(() => void runPending().catch(() => undefined));
      }, 128);
      return;
    }
    if (queue === undefined) requestAll();
    else pending.add(queue);
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (timer) outside(() => void runPending().catch(() => undefined));
    });
  }

  async function prepare(kindId: string, input: unknown, caller: ExecutionContext, enqueueOptions: EnqueueOptions, batchLocale?: TaskRecord["localization"]) {
    const kind = kinds.get(kindId);
    if (!kind) throw new WorkspaceError("not_found", `There is no kind of task ${kindId}.`);
    // Modules enqueue outbox work for committed changes under the workspace's own scope-free identity.
    const systemEvent = kind.queue === "events" && caller.actor === SYSTEM_ACTOR && caller.channel === "automation"
      && !caller.scopes.length && !caller.delegation && caller.workspace === taskPrincipal.getStore()?.workspace;
    const like = enqueueOptions.like;
    const earlier = like !== undefined ? await repository.get(typeof like === "string" ? like : like.id) : undefined;
    if (typeof like === "object" && (!completedFor(earlier, caller.workspace, kindId, input) || earlier.actor.kind !== like.actor.kind
      || earlier.actor.id !== like.actor.id || !isDeepStrictEqual(earlier.output, like.output))) {
      throw new WorkspaceError("not_found", "There is no matching completed task to go on from.");
    }
    // One no longer kept, its organization's retention past, leaves the work to the caller's context.
    if (earlier && (earlier.workspace !== caller.workspace || earlier.kind !== kindId)) throw new WorkspaceError("not_found", "There is no such task to go on from.");
    const context: GrantContext = systemEvent || earlier ? caller : withinTask(caller);
    // A queued child cannot restore a connector's live credential from the person's app grant.
    if (context.delegation?.task) throw missingGrant();
    const queue = queues.get(kind.queue)!;
    const at = now();
    const localization = context.localization ?? batchLocale ?? await options.localize?.(subjectOf(context)) ?? productLocalization;
    const reach = context[admittedReach];
    const parent = systemEvent ? undefined : taskPrincipal.getStore();
    if (enqueueOptions.parent !== undefined && enqueueOptions.parent !== parent?.taskId) {
      throw new WorkspaceError("forbidden", "Only the executing task can start work as its child.");
    }
    const rootTask = parent?.[receiptRoot]?.id;
    const record: TaskRecord = {
      id: enqueueOptions.id ?? randomUUID(), workspace: context.workspace, kind: kindId, queue: queue.name, priority: enqueueOptions.priority ?? "batch",
      state: enqueueOptions.waitingFor ? "waiting" : "queued", ...(enqueueOptions.waitingFor && { waitingFor: enqueueOptions.waitingFor }),
      input: JSON.parse(JSON.stringify(input ?? null)), attempts: 0, maxAttempts: enqueueOptions.maxAttempts ?? kind.maxAttempts ?? 5,
      runAfter: enqueueOptions.runAfter ?? (enqueueOptions.waitingFor ? untilSignalled : at), ...(enqueueOptions.idempotencyKey ? { idempotencyKey: enqueueOptions.idempotencyKey } : {}),
      actor: reach ? { ...context.actor, reach, ...(context[boundTargets] && { bindings: context[boundTargets] }), ...(rootTask && { rootTask }) } : context.actor, localization: { ...localization }, scopes: context.scopes, requestId: context.requestId, correlationId: context.correlationId ?? context.requestId,
      cancelRequested: false, createdAt: at, ...(context.delegation ? { grantId: context.delegation.grant } : {}),
      // As the earlier task was asked for: the same principal, reach, scopes and app.
      ...(earlier ? { actor: earlier.actor, scopes: earlier.scopes, localization: earlier.localization, correlationId: earlier.correlationId, ...(earlier.grantId ? { grantId: earlier.grantId } : {}) } : {}),
    };
    if (earlier && !earlier.grantId) delete record.grantId;
    return { record, queue, context };
  }

  // Hints avoid scanning the queue for each save. A miss (another process, eviction or rollback)
  // simply admits an extra refresh. Only the durable record inside the queue transaction can join.
  const refreshes = new Map<string, string>();
  async function queuedRefresh(store: TaskRepository, record: TaskRecord) {
    if (record.priority !== "interactive" || record.actor.kind !== "system" || record.actor.reach || record.grantId
      || !record.idempotencyKey || record.state !== "queued" || record.runAfter !== record.createdAt) return;
    const key = JSON.stringify([record.workspace, record.kind, record.actor, record.scopes, record.input]);
    const id = refreshes.get(key);
    if (id) {
      const prior = await store.get(id, record.queue);
      if (prior?.state === "queued" && !prior.cancelRequested && prior.attempts === 0 && prior.startedAt === undefined && prior.runAfter <= record.createdAt
        && prior.workspace === record.workspace && prior.kind === record.kind && prior.priority === record.priority && !prior.grantId
        && isDeepStrictEqual(prior.actor, record.actor) && isDeepStrictEqual(prior.scopes, record.scopes)
        && isDeepStrictEqual(prior.input, record.input)) return prior;
    }
    if (refreshes.size >= 512) refreshes.delete(refreshes.keys().next().value!);
    refreshes.set(key, record.id);
  }

  const canJoin = new WeakSet<TaskRecord>();
  async function addPage(store: TaskRepository, queue: string, records: TaskRecord[]) {
    const pending: TaskRecord[] = [];
    for (const record of records) if (!canJoin.has(record) || !await queuedRefresh(store, record)) pending.push(record);
    if (pending.length) return store.addDeliveries!(queue, pending);
  }

  // Independent event subscribers prepare each record with its own trace
  // and principal. Interactive callers never retry an already failed key.
  const admit = collectPage<TaskRecord, void>(32, async (_scope, records) => {
    const queue = queues.get(records[0].queue)!;
    await inQueue(queue.name, async store => {
      const counts = await addPage(store, queue.name, records);
      if (counts && (counts.total > queue.maxWaiting || counts.largest > queue.maxWaitingPerOrganization)) {
        throw new CapacityWait("rate_limited", "The queue has no room for this page.");
      }
    });
    if (timer) soon(queue.name, records[0].workspace);
    return records.map(() => undefined);
  });

  async function enqueue(kindId: string, input: unknown, caller: ExecutionContext, enqueueOptions: EnqueueOptions = {}, refresh = false) {
    const { record, queue, context } = await prepare(kindId, input, caller, enqueueOptions);
    const CapacityError = enqueueOptions.waitForCapacity && enqueueOptions.idempotencyKey ? CapacityWait : WorkspaceError;
    const { task, position } = await inQueue(queue.name, async (store) => {
      const prior = refresh && await queuedRefresh(store, record);
      const added = prior || await store.add(record);
      // Asked for before under the same key: that task is the answer.
      if (added.id !== record.id) return { task: added };
      // It has to fit; when it does not, the transaction takes it back.
      const counts = await store.admission?.(added, Math.max(now(), added.runAfter), Math.max(1, queue.organizationShare));
      if ((counts?.total ?? await store.waiting(queue.name)) > queue.maxWaiting) {
        throw new CapacityError("rate_limited", `The ${queue.name} queue is full. Try again in a little while.`);
      }
      if ((counts?.own ?? await store.waiting(queue.name, context.workspace)) > queue.maxWaitingPerOrganization) {
        throw new CapacityError("rate_limited", `This organization has as many ${queue.name} tasks waiting as it may. Try again when some have run.`);
      }
      return { task: added, position: added.state === "queued" ? counts?.position : undefined };
    });
    if (timer) soon(task.queue, task.workspace);
    return position === undefined ? view(task) : viewOf(task, position);
  }

  return {
    async enqueuePage(kindId, entries, caller, priority) {
      if (!entries.length) return;
      if (caller.actor.kind !== "system" || caller.delegation || caller.channel !== "automation") {
        throw new WorkspaceError("forbidden", "Only internal work can schedule a page of tasks.");
      }
      if (!repository.addDeliveries || !repository.retryFailedKeys) {
        for (const { input, key, trace, refresh } of entries) {
          if (!key) throw new Error("Every task in a page needs a replay key.");
          const task = await enqueue(kindId, input, trace ? { ...caller, requestId: trace.requestId, correlationId: trace.correlationId } : caller,
            { idempotencyKey: key, priority, waitForCapacity: true }, refresh);
          if (priority === "batch" && task.state === "failed") await repository.retry(task.id, now());
        }
        return;
      }
      const records: TaskRecord[] = [];
      for (const { input, key, trace, refresh } of entries) {
        if (!key) throw new Error("Every task in a page needs a replay key.");
        const context = trace ? { ...caller, requestId: trace.requestId, correlationId: trace.correlationId } : caller;
        const { record } = await prepare(kindId, input, context, { idempotencyKey: key, priority }, records[0]?.localization);
        if (refresh) canJoin.add(record);
        records.push(record);
      }
      // A traced outbox handoff must join its own transaction even when only one row remains.
      if (priority === "interactive" && records.length === 1 && !entries[0].trace) {
        await admit(JSON.stringify([caller.workspace, kindId]), records[0]);
        return;
      }
      const queue = queues.get(records[0].queue)!;
      await inQueue(queue.name, async store => {
        const counts = await addPage(store, queue.name, records);
        if (counts && (counts.total > queue.maxWaiting || counts.largest > queue.maxWaitingPerOrganization)) {
          throw new CapacityWait("rate_limited", "The queue has no room for this page.");
        }
        if (priority !== "batch" || counts?.inserted === records.length) return;
        const retried = await store.retryFailedKeys!(queue.name, caller.workspace, kindId, entries.map(entry => entry.key), now());
        if (retried && (await store.waiting(queue.name) > queue.maxWaiting
          || await store.waiting(queue.name, caller.workspace) > queue.maxWaitingPerOrganization)) {
          throw new CapacityWait("rate_limited", "The queue has no room for this page.");
        }
      });
      if (timer) soon(queue.name, caller.workspace);
    },
    ...(repository.addDeliveries && {
      async enqueueDeliveries(kindId: string, deliveries: readonly TaskDelivery[]) {
        const name = kinds.get(kindId)?.queue;
        const queue = name && queues.get(name);
        if (!queue || queue.name !== "events") throw new Error("Only outbox deliveries can be scheduled together.");
        const locales = new Map<string, TaskRecord["localization"]>();
        const records: TaskRecord[] = [];
        for (const { input, context, key } of deliveries) {
          if (context.actor !== SYSTEM_ACTOR || context.scopes.length || context.delegation || context.channel !== "automation" || !key) {
            throw new Error("An event handoff requires the internal principal and an idempotency key.");
          }
          const { record } = await prepare(kindId, input, context, { idempotencyKey: key }, locales.get(context.workspace));
          locales.set(context.workspace, record.localization);
          records.push(record);
        }
        await inQueue(queue.name, async store => {
          const counts = await store.addDeliveries!(queue.name, records);
          if (counts && (counts.total > queue.maxWaiting || counts.largest > queue.maxWaitingPerOrganization)) {
            throw new WorkspaceError("rate_limited", "The events queue has no room for this batch.");
          }
        });
        if (timer) soon(queue.name);
      },
    }),
    defineQueue(queue) {
      if (queues.has(queue.name)) throw new Error(`The queue ${queue.name} is defined twice.`);
      queues.set(queue.name, queue);
    },
    define(kind) {
      if (kinds.has(kind.kind)) throw new Error(`The kind of task ${kind.kind} is defined twice.`);
      if (!queues.has(kind.queue)) throw new Error(`The kind of task ${kind.kind} names the queue ${kind.queue}, which is not defined.`);
      kinds.set(kind.kind, kind);
    },
    registerAgentCheck(check) {
      if (agentCheck) throw new Error("Two registries check agent tasks.");
      agentCheck = check;
    },
    enqueue: (kind, input, caller, options) => enqueue(kind, input, caller, options),
    async ownedTask(id, caller, required = "read") {
      const record = await repository.get(id);
      if (!record || record.workspace !== caller.workspace || record.actor.id !== caller.actor.id
        || record.actor.kind !== caller.actor.kind || record.actor.agent?.id !== caller.actor.agent?.id || record.grantId !== caller.delegation?.grant) return undefined;
      try {
        const current = await contextOf(record, record.state !== "failed" && record.state !== "cancelled");
        if (!current?.scopes.includes(required)) return undefined;
        return { kind: record.kind, state: record.state, checkpoint: record.checkpoint };
      } catch (error) {
        // This caller already owns the task. Withhold its result without identifying the resource it lost.
        if (isWorkspaceError(error) && error.code === "not_found") {
          throw new WorkspaceError("forbidden", "You no longer have access to a resource used by this task.", { detail: { resolution: "ask_resource_owner" } });
        }
        throw error;
      }
    },
    async refusedInput(id, workspace, kind) {
      const task = await repository.get(id);
      if (task?.workspace === workspace && task.kind === kind && task.actor.kind === "person" && task.state === "failed" && task.error?.code === "forbidden") return task.input;
    },
    async completed(id, workspace, kind, input) {
      const task = await repository.get(id);
      return completedFor(task, workspace, kind, input) ? viewOf(task) : undefined;
    },
    async get(id) {
      const task = await repository.get(id);
      return task && view(task);
    },
    async list(filter) {
      return Promise.all((await repository.list(filter)).map(view));
    },
    async cancel(id) {
      const task = await repository.get(id);
      if (!task) return undefined;
      if (finished(task.state)) return view(task);
      const after = await repository.atomically(async (store) => {
        const cancelled = await store.cancel(id, now());
        if (cancelled?.state === "cancelled") await options.ending?.(cancelled);
        return cancelled;
      });
      if (after?.state === "cancelled") options.onEnded?.(viewOf(after));
      return after && view(after);
    },
    async retry(id) {
      const after = await repository.retry(id, now());
      if (after && timer) soon(after.queue);
      return after && view(after);
    },
    async wake(id, expectedReason) {
      const woken = expectedReason === undefined ? await repository.wake(id, now()) : await repository.atomically(async store => {
        const task = await store.get(id);
        return task?.waitingFor === expectedReason && await store.wake(id, now());
      });
      if (woken && timer) soon();
      return woken;
    },
    async stats() {
      const counts = await repository.counts();
      return [...queues.values()].map((queue) => {
        const state = breakers.get(queue.name);
        return {
          queue, runningHere: runningHere.get(queue.name) ?? 0,
          counts: Object.fromEntries(counts.filter((entry) => entry.queue === queue.name).map((entry) => [entry.state, entry.count])),
          ...(state?.restingUntil && state.restingUntil > now() ? { restingUntil: state.restingUntil } : {}),
        };
      });
    },
    tick,
    async idle() {
      while (inFlight.size || passing) {
        await Promise.all([...inFlight, passing]);
      }
    },
    start(intervalMs = 1000) {
      if (timer) return;
      timer = setInterval(() => void tick().catch(() => undefined), intervalMs);
      timer.unref?.();
      soon();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      cancelDeferred();
      await Promise.all([...inFlight]);
    },
    async drain(graceMs) {
      draining ??= "waiting";
      if (timer) clearInterval(timer);
      timer = undefined;
      cancelDeferred();
      await passing?.catch(() => undefined);
      let wait: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        Promise.all([...inFlight]).then(() => true),
        new Promise<boolean>((resolve) => { wait = setTimeout(() => resolve(false), graceMs); }),
      ]);
      clearTimeout(wait);
      if (finished) return 0;
      // The leases first, so that another worker may take them now; then the attempts here stop as if they lost them.
      draining = "releasing";
      const released = await repository.releaseHeld(worker, now());
      for (const stop of handBack) stop();
      await Promise.all([...inFlight]);
      return released;
    },
  };
}
