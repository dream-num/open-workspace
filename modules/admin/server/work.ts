import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { taskStates, type TaskState } from "@open-workspace/core/task";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { taskSchema } from "@open-workspace/server-core/tasks/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";

/*
 * Reporting in Admin (W7, W14; ADM-04): the organization's audit log, its events, its tasks with cancel and try
 * again, and, for the deployment's administrators, the queues with their limits and what waits in them. An
 * organization's owners and administrators see their organization's; nothing here shows what a file holds.
 */

const base = { version: 1, module: "admin", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, execution: "inline", administrative: true } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;
const limit = { type: "integer", minimum: 1, maximum: 500 };

function administering(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators see its reports.");
}

const auditResource: JsonSchema = {
  type: "object", required: ["workspace", "type", "id"],
  properties: {
    workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" },
    source: { type: "object", required: ["connection", "id"], properties: { connection: { type: "string" }, id: { type: "string" } } },
  },
};

const auditSchema: JsonSchema = {
  type: "object", required: ["id", "at", "actor", "channel", "capability", "outcome", "requestId"],
  properties: {
    id: { type: "string" }, at: { type: "number" }, channel: { type: "string" }, capability: { type: "string" }, outcome: { type: "string" },
    requestId: { type: "string" }, correlationId: { type: "string" }, taskId: { type: "string" }, workspace: { type: "string" },
    actor: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } },
    operation: {
      type: "object", description: "Service and resource attribution, when the operation supplies it.",
      properties: {
        service: { type: "string" }, onBehalfOf: { type: "string" }, parent: auditResource, resource: auditResource,
        resourceRevision: { type: "integer" }, model: { type: "string" },
        use: { type: "string" }, engine: { type: "string" }, connection: { type: "string" }, seconds: { type: "number" }, ending: { type: "string" },
        residency: {
          type: "object", description: "For a residency check that refused: what was about to be done with the organization's data, and where.",
          properties: { action: { type: "string", enum: ["store", "process", "send"] }, organizationRegion: { type: "string" }, region: { type: "string" }, destination: { type: "string" } },
        },
      },
    },
    delegation: { type: "object", description: "The app the actor acted through, when an app did it for them.", properties: { client: { type: "string" }, name: { type: "string" }, grant: { type: "string" } } },
  },
};
const eventSchema: JsonSchema = {
  type: "object", required: ["id", "type", "time", "actorid", "correlationid"],
  properties: { id: { type: "string" }, type: { type: "string" }, subject: { type: "string" }, time: { type: "string" }, actorid: { type: "string" }, correlationid: { type: "string" }, data: {} },
};

export function workCapabilities(options: { tasks?: Tasks; audit?: AuditRepository; events?: Events }): Capability[] {
  const { tasks, audit, events } = options;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const theirs = async (context: ExecutionContext, id: string) => {
    administering(context);
    const task = await tasks!.get(id);
    if (!task || task.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such task in this organization.");
    return task;
  };
  const found: Capability[] = [];
  if (audit) found.push(capability<{ actor?: string; capability?: string; outcome?: string; before?: string; limit?: number }>({
    ...query, id: "admin.audit.list",
    description: "The organization's audit log, newest first: every command run and every call refused, with who, through what, as part of which request and chain, and how it ended. Filter by actor, capability or outcome; `before` is the last record of the page before.",
    input: { type: "object", additionalProperties: false, properties: { actor: { type: "string" }, capability: { type: "string" }, outcome: { type: "string" }, before: { type: "string" }, limit } },
    output: { type: "array", items: auditSchema },
  }, async (input, context) => {
    administering(context);
    return audit.list({ workspace: context.workspace, ...input, limit: input.limit ?? 100 });
  }));
  if (events) found.push(capability<{ type?: string; before?: string; limit?: number }>({
    ...query, id: "admin.event.list",
    description: "The organization's events, newest first, as their subscribers receive them: what happened, to what, caused by whom, in which chain of work.",
    input: { type: "object", additionalProperties: false, properties: { type: { type: "string" }, before: { type: "string" }, limit } },
    output: { type: "array", items: eventSchema },
  }, async (input, context) => {
    administering(context);
    return events.list({ workspace: context.workspace, ...input, limit: input.limit ?? 100 });
  }));
  if (tasks) found.push(
    capability<{ queue?: string; states?: TaskState[]; before?: number; limit?: number }>({
      ...query, id: "admin.task.list",
      description: "The organization's tasks, newest first, whoever asked for them: event deliveries, flow runs and the rest, each with where it stands.",
      input: { type: "object", additionalProperties: false, properties: { queue: { type: "string" }, states: { type: "array", items: { enum: [...taskStates] } }, before: { type: "number" }, limit } },
      output: { type: "array", items: taskSchema },
    }, async (input, context) => {
      administering(context);
      return tasks.list({ workspace: context.workspace, ...input, limit: input.limit ?? 100 });
    }),
    capability<{ id: string }>({
      ...command, id: "admin.task.cancel",
      description: "Stops one of the organization's tasks: at once while it waits, as soon as it can while it runs.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    }, async ({ id }, context) => { await theirs(context, id); return (await tasks.cancel(id))!; }),
    capability<{ id: string }>({
      ...command, id: "admin.task.retry",
      description: "Puts a failed or cancelled task of the organization back in its queue, with its attempts counted afresh: an event's delivery is handed on again.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    }, async ({ id }, context) => {
      const task = await theirs(context, id);
      if (task.state !== "failed" && task.state !== "cancelled") throw new WorkspaceError("conflict", "Only a task that failed or was cancelled is tried again.");
      return (await tasks.retry(id))!;
    }),
    capability<Record<string, never>>({
      ...query, id: "admin.queue.list",
      description: "The deployment's queues: each with its limits, how many tasks it has in each state, how many run in this process, and whether it rests because the service behind it is out of reach. For the deployment's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: { type: "object", required: ["queue", "counts", "runningHere"], properties: { queue: { type: "object" }, counts: { type: "object" }, runningHere: { type: "integer" }, restingUntil: { type: "number" } } } },
    }, async (_input, context) => {
      if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the deployment's administrators see its queues.");
      return tasks.stats();
    }),
  );
  return found;
}
