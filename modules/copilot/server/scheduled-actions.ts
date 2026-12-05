import { randomUUID } from "node:crypto";
import {
  AGENT_STEP, AUTONOMOUS_USE, PROACTIVE_RULE, SCHEDULED_ACTION_METADATA, scheduledActionOperations,
  type ScheduledActionList, type ScheduledActionView,
} from "@open-workspace/copilot-contracts";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, LocalDateTime, TimeZoneId } from "@open-workspace/core/localization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Policy } from "./policy.ts";
import type { Agents } from "./workspace-agent.ts";

/*
 * Personal scheduled assistant actions (BP36; FLW-BP-002). Built directly on Automation's verified,
 * durable zoned scheduler (`automation.flow.*`) and Copilot's `copilot.agent.step` through the capability
 * registry — zero cross-module imports and zero duplicate scheduling engines.
 */

interface FlowLike {
  id: string;
  name: string;
  owner: { id: string; name: string };
  enabled: boolean;
  draftRevision: number;
  activeRevision?: number;
  service?: unknown;
  paused?: { reason: string; at: number; by?: string };
  lastRun?: { id: string; state: string; at: number };
  schedule?: {
    cron?: string;
    every?: string;
    after?: string;
    timeZone: TimeZoneId;
    dst: DstPolicy;
    expired: "cancel" | "keep";
    next?: { occurrence: LocalDateTime; at: Instant };
  };
  definition?: {
    document?: { metadata?: Record<string, unknown> };
    schedule?: { cron?: string; every?: unknown; after?: unknown };
    do?: Record<string, Record<string, unknown>>[];
  };
}

const DEFAULT_OUTPUT_SCHEMA: JsonSchema = {
  type: "object",
  required: ["summary"],
  properties: {
    summary: { type: "string", description: "Concise summary of the scheduled assistant run." },
    items: { type: "array", items: { type: "string" }, description: "Key findings or action items." },
  },
};

function extractAssistantDetails(flow: FlowLike): { prompt: string; tools: string[] } | undefined {
  const meta = flow.definition?.document?.metadata?.[SCHEDULED_ACTION_METADATA] as { kind?: unknown; prompt?: unknown; tools?: unknown } | undefined;
  if (meta && typeof meta === "object" && typeof meta.prompt === "string") {
    const tools = Array.isArray(meta.tools) ? meta.tools.filter((entry): entry is string => typeof entry === "string") : [];
    return { prompt: meta.prompt, tools };
  }
  const tasks = flow.definition?.do;
  if (!Array.isArray(tasks)) return undefined;
  for (const entry of tasks) {
    if (!entry || typeof entry !== "object") continue;
    for (const task of Object.values(entry)) {
      if (!task || typeof task !== "object") continue;
      const call = typeof task.call === "string" ? task.call.split(":")[0] : undefined;
      const withInput = task.with as Record<string, unknown> | undefined;
      if (call === AGENT_STEP) {
        const prompt = typeof withInput?.task === "string" ? withInput.task : flow.name;
        const tools = Array.isArray(withInput?.tools) ? withInput.tools.filter((item): item is string => typeof item === "string") : [];
        return { prompt, tools };
      }
      if (call?.startsWith("automation.ai.")) {
        const prompt = typeof withInput?.prompt === "string" ? withInput.prompt
          : typeof withInput?.instructions === "string" ? withInput.instructions
          : typeof withInput?.question === "string" ? withInput.question : flow.name;
        return { prompt, tools: [] };
      }
    }
  }
  return undefined;
}

function toView(flow: FlowLike, details: { prompt: string; tools: string[] }): ScheduledActionView {
  const metaSchedule = flow.definition?.document?.metadata?.schedule as { timeZone?: TimeZoneId; dst?: DstPolicy; expired?: "cancel" | "keep" } | undefined;
  const cron = flow.schedule?.cron ?? (typeof flow.definition?.schedule?.cron === "string" ? flow.definition.schedule.cron : undefined);
  const every = flow.schedule?.every ?? (typeof flow.definition?.schedule?.every === "string" ? flow.definition.schedule.every : undefined);
  const after = flow.schedule?.after ?? (typeof flow.definition?.schedule?.after === "string" ? flow.definition.schedule.after : undefined);
  const timeZone = flow.schedule?.timeZone ?? metaSchedule?.timeZone;
  const dst = flow.schedule?.dst ?? metaSchedule?.dst;
  const expired = flow.schedule?.expired ?? metaSchedule?.expired;
  return {
    id: flow.id,
    name: flow.name,
    prompt: details.prompt,
    tools: details.tools,
    enabled: flow.enabled,
    ...(cron ? { cron } : {}),
    ...(every ? { every } : {}),
    ...(after ? { after } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(dst ? { dst } : {}),
    ...(expired ? { expired } : {}),
    ...(flow.schedule?.next ? { next: flow.schedule.next } : {}),
    ...(flow.lastRun ? { lastRun: flow.lastRun } : {}),
    ...(flow.paused ? { paused: flow.paused } : {}),
    draftRevision: flow.draftRevision,
    ...(flow.activeRevision !== undefined ? { activeRevision: flow.activeRevision } : {}),
  };
}

export interface ScheduledActionsOptions {
  registry: CapabilityRegistry;
  configuration: ConfigurationService;
  models: Pick<ModelService, "available">;
  policy: Pick<Policy, "explain">;
  agents: Pick<Agents, "acting">;
  events?: Events;
}

export function scheduledActionCapabilities(options: ScheduledActionsOptions): Capability[] {
  const { registry, configuration, models, policy, agents, events } = options;
  const base = {
    version: 1,
    module: "copilot",
    channels: ["http", "mcp", "cli"] as const,
    execution: "inline" as const,
    openWorld: false,
    leftOut: { automation: "Not a step of flows: scheduled assistant actions are managed by people or assistants and themselves run as scheduled flows." },
  };
  const automationAvailable = () => registry.definitions().some((entry) => entry.id === "automation.flow.create");
  const forward = (context: ExecutionContext): ExecutionContext => {
    const { idempotencyKey: _key, ...rest } = context;
    return { ...rest, requestId: randomUUID(), causationId: context.requestId };
  };

  async function list(context: ExecutionContext): Promise<ScheduledActionList> {
    const availability = !automationAvailable()
      ? { state: "not_enabled" as const, reason: "Scheduled assistant actions require the Flows module." }
      : await models.available(AUTONOMOUS_USE, context);
    const limit = await configuration.value<number>("automation.activeScheduledActionsPerPerson", { organization: context.workspace }).catch(() => undefined) ?? 10;
    if (!automationAvailable()) return { actions: [], activeCount: 0, limit, availability };
    const flows = await registry.execute("automation.flow.list", { format: "document", starter: "schedule" }, forward(context)) as FlowLike[];
    const actions: ScheduledActionView[] = [];
    for (const flow of flows) {
      if (flow.service || flow.owner.id !== context.actor.id) continue;
      const details = extractAssistantDetails(flow);
      if (!details) continue;
      actions.push(toView(flow, details));
    }
    const activeCount = actions.filter((action) => action.enabled).length;
    return { actions, activeCount, limit, availability };
  }

  async function create(input: {
    name: string;
    prompt: string;
    cron: string;
    timeZone?: TimeZoneId;
    dst?: DstPolicy;
    expired?: "cancel" | "keep";
    tools?: string[];
    enabled?: boolean;
  }, context: ExecutionContext): Promise<ScheduledActionView> {
    if (context.actor.kind !== "person" || context.actor.agent) {
      throw new WorkspaceError("forbidden", "Only a person can schedule their own assistant actions.");
    }
    if (!automationAvailable()) {
      throw new WorkspaceError("not_enabled", "Scheduled assistant actions require the Flows module, which is not enabled here.");
    }
    const availability = await models.available(AUTONOMOUS_USE, context);
    if (availability.state !== "ready") {
      throw new WorkspaceError(
        availability.state === "not_enabled" ? "not_enabled" : "not_configured",
        availability.reason ?? "Configure a model for Workspace Agent on its own before scheduling assistant actions.",
      );
    }
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    const cron = input.cron.trim();
    if (!name || !prompt || !cron) {
      throw new WorkspaceError("invalid_input", "A scheduled assistant action needs a name, a prompt and a cron schedule.");
    }
    const enable = input.enabled ?? (context.channel !== "mcp");
    if (enable && (context.channel === "mcp" || context.delegation)) {
      throw new WorkspaceError("forbidden", "A person must turn a scheduled assistant action on from their own session. Pass enabled: false over MCP to save an inactive draft.");
    }
    if (enable) {
      const proactive = await configuration.value<boolean>(PROACTIVE_RULE, placesOf(context.workspace, context.actor.id));
      if (proactive === false) {
        throw new WorkspaceError("not_enabled", "Proactive mode is off (copilot.agentProactive). Enable it before turning on scheduled assistant actions.");
      }
    }
    const tools = [...new Set((input.tools ?? []).map((entry) => entry.trim()).filter(Boolean))];
    const agent = await agents.acting(context);
    if (tools.length) {
      const acting: ExecutionContext = {
        ...forward(context),
        actor: { ...context.actor, agent: { ...agent, onItsOwn: true } },
        channel: "mcp",
      };
      for (const toolId of tools) {
        const explained = await policy.explain(acting, toolId);
        if (explained.decision === "forbidden") {
          throw new WorkspaceError("forbidden", `Agent policy forbids ${toolId}: ${explained.because}`, {
            detail: { fields: ["tools"], rule: explained.rule },
          });
        }
      }
    }

    const scheduleMeta: Record<string, unknown> = {};
    if (input.timeZone) scheduleMeta.timeZone = input.timeZone;
    if (input.dst) scheduleMeta.dst = input.dst;
    if (input.expired) scheduleMeta.expired = input.expired;
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "scheduled-action";
    const definition = {
      document: {
        dsl: "1.0.0",
        namespace: context.workspace,
        name: slug,
        version: "1.0.0",
        title: name,
        metadata: {
          ...(Object.keys(scheduleMeta).length ? { schedule: scheduleMeta } : {}),
          [SCHEDULED_ACTION_METADATA]: { kind: "assistant", prompt, tools },
        },
      },
      schedule: { cron },
      do: [
        {
          assistant: {
            call: `${AGENT_STEP}:1@default`,
            with: { task: prompt, tools, output: DEFAULT_OUTPUT_SCHEMA },
            export: { as: "${ $context + { assistant: . } }" },
          },
        },
      ],
    };

    const created = await registry.execute("automation.flow.create", { name, definition }, forward(context)) as FlowLike;
    try {
      const verified = await registry.execute("automation.flow.verify", { id: created.id, revision: created.draftRevision }, forward(context)) as {
        findings: { severity: string; message: string; fix: string; pointer?: string }[];
      };
      const errors = verified.findings.filter((finding) => finding.severity === "error");
      if (errors.length) {
        throw new WorkspaceError("invalid_input", `${errors[0].message} ${errors[0].fix}`, { detail: { findings: errors } });
      }
      const finalFlow = enable
        ? await registry.execute("automation.flow.turnon", { id: created.id, revision: created.draftRevision }, forward(context)) as FlowLike
        : created;
      await events?.publish(context, "copilot.schedule.changed", { id: finalFlow.id, action: enable ? "enabled" : "created" }, { subject: agent.id });
      return toView(finalFlow, { prompt, tools });
    } catch (error) {
      await registry.execute("automation.flow.delete", { id: created.id }, forward(context)).catch(() => undefined);
      throw error;
    }
  }

  return [
    {
      definition: {
        ...base,
        ...scheduledActionOperations.list,
        kind: "query",
        effect: "none",
        idempotent: true,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "copilot.agent" }],
      } satisfies CapabilityDefinition,
      run: (_input, context) => list(context),
    },
    {
      definition: {
        ...base,
        ...scheduledActionOperations.create,
        kind: "command",
        effect: "write",
        idempotent: false,
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: "copilot.agent" }],
      } satisfies CapabilityDefinition,
      run: (input, context) => create(input as Parameters<typeof create>[0], context),
    },
  ];
}
