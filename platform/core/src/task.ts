import type { CapabilityAct } from "./capability.ts";
import type { ExecutionContext } from "./context.ts";
import { errorBodySchema, type ErrorGuidance } from "./errors.ts";
import type { EventDefinition } from "./event.ts";
import { resourceRefSchema, type ResourceRef, type ResourceUse } from "./resource.ts";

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

/** Stored with the task principal. Only identifiers and the actions to recheck are retained. */
export interface TaskReach {
  capability: string;
  confirmedInput?: string;
  /**
   * For a capability that resolves what its act will do (`confirmation` in server-core), the SHA-256 of what was
   * resolved and confirmed: the act runs only while it still resolves the same (AGP-031).
   */
  confirmedAct?: string;
  /** The rule that forbade the call and was excepted for it by an administrator's approved request (AGP-011). */
  exceptedRule?: string;
  /** The terminal trust the call came with (`Delegation.trust`): the task's steps are trusted only while it still holds. */
  trust?: string;
  /** Private operation identity for idempotent reuse of a single-use item by the same task. */
  operation?: { key: string; fingerprint: string; idempotencyKey?: string };
  /** Which conditions applied when the capability was called. */
  conditions?: Record<string, boolean>;
  acts?: Pick<CapabilityAct, "act" | "resource">[];
  channel: ExecutionContext["channel"];
  items: readonly string[];
  uses: ResourceUse[];
  targets: ResourceRef[];
}

const id = { type: "string", minLength: 1 };
export const taskReachSchema = {
  type: "object", additionalProperties: false, required: ["capability", "channel", "items", "uses", "targets"],
  properties: {
    capability: id, confirmedInput: { type: "string" }, confirmedAct: { type: "string" }, exceptedRule: { type: "string" }, trust: { type: "string" }, channel: { enum: ["page", "http", "mcp", "cli", "automation"] },
    operation: { type: "object", additionalProperties: false, required: ["key", "fingerprint"],
      properties: { key: { type: "string" }, fingerprint: { type: "string" }, idempotencyKey: { type: "string" } } },
    conditions: { type: "object", additionalProperties: { type: "boolean" } },
    acts: { type: "array", items: { type: "object", additionalProperties: false, required: ["act", "resource"],
      properties: { act: { type: "string" }, resource: { type: "string" } } } },
    items: { type: "array", items: id }, targets: { type: "array", items: resourceRefSchema },
    uses: { type: "array", items: { type: "object", additionalProperties: false, required: ["resource", "action"],
      properties: { resource: resourceRefSchema, action: id } } },
  },
};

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
  error?: { code: string; message: string } & ErrorGuidance;
  /**
   * When the task was asked for with a `callback` address (AGF-005): the callback, a subscription of its own that
   * receives the task's end once, and in the answer to that call the secret its delivery is signed with.
   */
  callback?: { subscription: string; secret?: string };
}

/** What a capability that runs as a task answers with at once: the task to follow. */
export interface TaskHandle {
  task: string;
  state: TaskState;
  position?: number;
}

const taskEvent = (verb: string, description: string, more: Record<string, unknown> = {}): EventDefinition => ({
  type: `workspace.task.${verb}`, version: 1, description, resource: "workspace.task",
  data: {
    type: "object", required: ["id", "kind", "state"],
    properties: {
      id: { type: "string" }, kind: { type: "string" }, state: { type: "string" },
      capability: { type: "string", description: "The capability it ran, for a task a capability answered with." }, ...more,
    },
  },
});

/**
 * A task someone asked for has ended (AGF-005). The event names the task; whoever asked for it reads its output with
 * `workspace.task.get`. Work the workspace does for nobody in particular, such as delivering events, tells nothing.
 */
export const taskEvents: EventDefinition[] = [
  taskEvent("completed", "A task someone asked for ended done. Its output is read with workspace.task.get."),
  taskEvent("failed", "A task someone asked for ended failed, with the reason.", {
    error: { ...errorBodySchema, properties: { ...errorBodySchema.properties, code: { type: "string" } } },
  }),
  taskEvent("cancelled", "A task someone asked for was cancelled before it ended."),
];
