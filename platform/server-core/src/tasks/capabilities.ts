import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { taskStates, type TaskView } from "@open-workspace/core/task";
import { agentCall } from "../agents.ts";
import type { Placement, ResourceResolver } from "../authorization.ts";
import type { Capability } from "../capabilities.ts";
import type { Tasks } from "./queue.ts";

/*
 * A person's tasks, for the page and for programs: what they asked for, where it stands, and stopping it. The
 * organization's administrators see and stop every task of the organization; Admin's queue page is theirs too
 * (modules/admin).
 */

export const taskSchema: JsonSchema = {
  type: "object", required: ["id", "kind", "queue", "workspace", "state", "priority", "attempts", "maxAttempts", "createdAt", "actor"],
  properties: {
    id: { type: "string" }, kind: { type: "string" }, queue: { type: "string" }, workspace: { type: "string" },
    state: { enum: [...taskStates] }, priority: { enum: ["interactive", "batch"] },
    position: { type: "integer", description: "While queued, its zero-based position among eligible work, by organization share, priority and age. The position changes as work and leases change." },
    attempts: { type: "integer" }, maxAttempts: { type: "integer" }, createdAt: { type: "number" }, startedAt: { type: "number" }, endedAt: { type: "number" },
    runAfter: { type: "number", description: "While waiting or retrying: when it is tried next." },
    waitingFor: { type: "string" }, cancelRequested: { type: "boolean" },
    actor: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } },
    output: {}, error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } },
  },
};

const base = {
  version: 1, module: "workspace", channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] }, openWorld: false,
  leftOut: { automation: "Not a step of flows: a person and the apps that act for them follow and cancel their own tasks, and a flow's own runs are in automation.run.list." },
} as const;
const mayRead = (context: ExecutionContext, task: TaskView | undefined): task is TaskView =>
  Boolean(task && task.workspace === context.workspace && (task.actor.id === context.actor.id || administers(context.role) || context.scopes.includes("admin")));

/** A task result follows its original actor and delegation, including the live checks on the work it delivers. */
export function taskResourceResolver(tasks: Tasks): ResourceResolver {
  return {
    type: "workspace.task",
    async resolve(workspace, ids, caller) {
      const found = new Map<string, Placement>();
      if (caller.workspace !== workspace) return found;
      for (const id of ids) {
        if (await tasks.ownedTask(id, caller)) found.set(id, { owner: caller.actor.id, parents: [] });
      }
      return found;
    },
  };
}

export function taskCapabilities(tasks: Tasks): Capability[] {
  const target = (id: string, context: ExecutionContext, action: string) => agentCall(context)
    ? [{ resource: { workspace: context.workspace, type: "workspace.task", id }, action }] : [];
  const mine = async (context: ExecutionContext, id: string) => {
    const task = await tasks.get(id);
    if (!mayRead(context, task) || (agentCall(context) && !await tasks.ownedTask(id, context))) throw new WorkspaceError("not_found", "There is no such task of yours.");
    return task;
  };
  const definitions: Record<string, CapabilityDefinition> = {
    get: {
      ...base, id: "workspace.task.get", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "workspace.task" }],
      description: "Where a task stands: queued with its position, running, waiting for a service, retrying, done with its output, failed with the reason, or cancelled.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    },
    list: {
      ...base, id: "workspace.task.list", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "workspace.task" }],
      description: "Lists the caller's own tasks, newest first, each with where it stands as workspace.task.get tells it. states keeps only the tasks in those states; limit is how many come back, 50 unless given.",
      input: { type: "object", additionalProperties: false, properties: { states: { type: "array", items: { enum: [...taskStates] } }, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      output: { type: "array", items: taskSchema },
    },
    cancel: {
      ...base, id: "workspace.task.cancel", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "cancel", resource: "workspace.task" }],
      description: "Stops a task: one that waits is cancelled at once, one that runs is asked to stop and ends cancelled when it does. A task that has ended stays as it ended.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    },
  };
  return [
    { definition: definitions.get, resources: ({ id }, context) => target(String(id), context, "read"), run: (input: { id: string }, context) => mine(context, input.id) },
    { definition: definitions.list, run: async (input: { states?: TaskView["state"][]; limit?: number }, context) => {
      const listed = await tasks.list({ workspace: context.workspace, actor: context.actor.id, ...(input.states ? { states: input.states } : {}), limit: input.limit ?? 50 });
      if (!agentCall(context)) return listed;
      const visible: TaskView[] = [];
      for (const task of listed) {
        try {
          if (await tasks.ownedTask(task.id, context)) visible.push(task);
        } catch (error) {
          if (!(error instanceof WorkspaceError) || !["forbidden", "not_found", "not_enabled"].includes(error.code)) throw error;
        }
      }
      return visible;
    } },
    { definition: definitions.cancel, resources: ({ id }, context) => target(String(id), context, "edit"), run: async (input: { id: string }, context) => {
      await mine(context, input.id);
      return (await tasks.cancel(input.id))!;
    } },
  ] as Capability[];
}
