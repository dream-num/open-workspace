import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { startEngine } from "./engine.ts";
import { AUTOMATION_REPOSITORY, type AutomationRepository, type Flow, type Starter, type Step } from "./repository.ts";

/*
 * Flows across modules (W7; docs/design/automation.md). A flow is a starter, an event some module declares, and a
 * step, a capability of another module, both from the registry, so a module that follows the rules is a starter
 * or a step without anyone editing a list (AG-06). Flows run as the person who made them, with the permission they
 * have when the flow runs (AG-08); the engine is in engine.ts. With F1 a flow becomes a file with several steps,
 * conditions and AI steps, and gets its builder.
 */

const flowSchema: JsonSchema = {
  type: "object", required: ["id", "name", "owner", "starter", "steps", "enabled", "createdAt"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, enabled: { type: "boolean" }, createdAt: { type: "number" },
    owner: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    starter: { type: "object", properties: { event: { type: "string" }, where: { type: "object" } } },
    steps: { type: "array", items: { type: "object", properties: { capability: { type: "string" }, input: { type: "object" } } } },
  },
};
const runSchema: JsonSchema = {
  type: "object", required: ["id", "flow", "event", "at", "state"],
  properties: {
    id: { type: "string" }, flow: { type: "string" }, event: { type: "string" }, at: { type: "number" }, task: { type: "string" },
    state: { type: "string", description: "How it went: suppressed, or the state of its task (queued, running, waiting, retrying, done, failed, cancelled)." },
    reason: { type: "string", description: "Why a run was suppressed: loop, its own chain set it off; limit, the flow ran as often as it may this minute." },
    error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } },
    output: {},
  },
};
const starterSchema: JsonSchema = {
  type: "object", required: ["event"], additionalProperties: false,
  properties: {
    event: { type: "string", description: "The type of event that sets the flow off, such as files.file.created. workspace.module.list names each module's events." },
    where: { type: "object", description: "Only events whose data has these values, such as {\"kind\": \"sheet\"}.", additionalProperties: { type: ["string", "number", "boolean", "null"] } },
  },
};
const stepSchema: JsonSchema = {
  type: "object", required: ["capability", "input"], additionalProperties: false,
  properties: {
    capability: { type: "string", description: "The id of a capability offered to automation, such as office.document.create." },
    input: { type: "object", description: "Its input. {{event.data.name}}, {{event.subject}} and the like are filled from the event." },
  },
};

const base = {
  version: 1, module: "automation", channels: ["http", "mcp", "cli"], execution: "inline", openWorld: false,
  leftOut: { automation: "Not a step of flows: flows and their runs are made, changed and read by people and the apps acting for them, not by other flows." },
} as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

export function automationCapabilities(repository: AutomationRepository, tasks: Tasks, checked: (flow: Flow) => Flow): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const mine = async (context: ExecutionContext, id: string) => {
    const flow = await repository.flow(context.workspace, id);
    // Somebody else's flow is theirs to change; the organization's administrators may switch any off (W5 brings sharing).
    if (!flow || (flow.owner.id !== context.actor.id && context.role !== "owner" && context.role !== "admin")) throw new WorkspaceError("not_found", "There is no such flow of yours.");
    return flow;
  };
  return [
    capability<{ name: string; starter: Starter; step: Step }>({
      ...command, id: "automation.flow.create", idempotent: false,
      description: "Makes a flow that runs as the caller: when an event of the starter's type happens in the organization, it calls the step's capability with the step's input, filled from the event. Answers with the flow, switched on.",
      input: { type: "object", required: ["name", "starter", "step"], additionalProperties: false, properties: { name: { type: "string" }, starter: starterSchema, step: stepSchema } },
      output: flowSchema,
    }, async ({ name, starter, step }, context) => {
      if (!name.trim()) throw new WorkspaceError("invalid_input", "A flow needs a name.");
      const flow = checked({
        id: randomUUID(), workspace: context.workspace, name: name.trim(), owner: { id: context.actor.id, name: context.actor.name },
        starter, steps: [step], enabled: true, createdAt: Date.now(),
      });
      await repository.putFlow(flow);
      return flow;
    }),
    capability<Record<string, never>>({
      ...query, id: "automation.flow.list",
      description: "The organization's flows: each with its starter, its step, who it runs as and whether it is switched on.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: { type: "array", items: flowSchema },
    }, (_input, context) => repository.flows(context.workspace)),
    capability<{ id: string; enabled: boolean }>({
      ...command, id: "automation.flow.update", idempotent: true,
      description: "Switches a flow on or off. A flow that is off is not set off by its starter; runs already waiting do nothing.",
      input: { type: "object", required: ["id", "enabled"], additionalProperties: false, properties: { id: { type: "string" }, enabled: { type: "boolean" } } },
      output: flowSchema,
    }, async ({ id, enabled }, context) => {
      const flow = { ...await mine(context, id), enabled };
      await repository.putFlow(flow);
      return flow;
    }),
    capability<{ id: string }>({
      ...command, id: "automation.flow.delete", idempotent: true, effect: "destructive",
      description: "Deletes a flow for good, by the id automation.flow.list gives, so that its starter no longer sets it off. Its runs stay in the history. Answers with the id.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["deleted"], properties: { deleted: { type: "string" } } },
    }, async ({ id }, context) => {
      await mine(context, id);
      await repository.removeFlow(context.workspace, id);
      return { deleted: id };
    }),
    capability<{ flow?: string; limit?: number }>({
      ...query, id: "automation.run.list",
      description: "The times flows were set off, newest first: each run with the event that started it and how it went, or why it was suppressed.",
      input: { type: "object", additionalProperties: false, properties: { flow: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      output: { type: "array", items: runSchema },
    }, async ({ flow, limit }, context) => Promise.all((await repository.runs(context.workspace, { ...(flow ? { flow } : {}), limit: limit ?? 50 })).map(async (run) => {
      const shown = { id: run.id, flow: run.flow, event: run.event, at: run.at };
      if (run.suppressed) return { ...shown, state: "suppressed", reason: run.suppressed };
      const task = run.task ? await tasks.get(run.task) : undefined;
      return { ...shown, ...(run.task ? { task: run.task } : {}), state: task?.state ?? "queued", ...(task?.error ? { error: task.error } : {}), ...(task?.output !== undefined ? { output: task.output } : {}) };
    }))),
  ];
}

export const automation: ServerModule = {
  manifest: { id: "automation", version: "0.1.0", platform: PLATFORM_API, requires: [AUTOMATION_REPOSITORY, EVENTS, TASKS, CAPABILITIES] },
  start(_context, services) {
    const repository = services.get(AUTOMATION_REPOSITORY);
    const tasks = services.get(TASKS);
    const engine = startEngine({ repository, events: services.get(EVENTS), tasks, registry: services.get(CAPABILITIES) });
    return { capabilities: automationCapabilities(repository, tasks, engine.checked) };
  },
};
