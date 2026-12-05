import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { dstPolicySchema, instantSchema, localDateTimeSchema, timeZoneSchema, type DstPolicy, type Instant, type LocalDateTime, type TimeZoneId } from "@open-workspace/core/localization";

/** Metadata key inside a FlowDocument marking a personal scheduled assistant action (FLW-BP-002). */
export const SCHEDULED_ACTION_METADATA = "scheduledAction";

export interface ScheduledActionView {
  id: string;
  name: string;
  prompt: string;
  tools: string[];
  enabled: boolean;
  cron?: string;
  every?: string;
  after?: string;
  timeZone?: TimeZoneId;
  dst?: DstPolicy;
  expired?: "cancel" | "keep";
  next?: { occurrence: LocalDateTime; at: Instant };
  lastRun?: { id: string; state: string; at: number };
  paused?: { reason: string; at: number; by?: string };
  draftRevision: number;
  activeRevision?: number;
}

export interface ScheduledActionList {
  actions: ScheduledActionView[];
  activeCount: number;
  limit: number;
  availability: Availability;
}

const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const integer = { type: "integer", minimum: 0 };
const expiredPolicy = { enum: ["cancel", "keep"], description: "Missed occurrence policy: cancel (default) records missed runs as suppressed; keep runs them late." };
const availabilitySchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["state"],
  properties: { state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] }, reason: text },
};
const actionViewSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "name", "prompt", "tools", "enabled", "draftRevision"],
  properties: {
    id, name: text, prompt: text, tools: { type: "array", items: text }, enabled: { type: "boolean" },
    cron: text, every: text, after: text,
    timeZone: timeZoneSchema, dst: dstPolicySchema, expired: expiredPolicy,
    next: { type: "object", additionalProperties: false, required: ["occurrence", "at"], properties: { occurrence: localDateTimeSchema, at: instantSchema } },
    lastRun: { type: "object", additionalProperties: false, required: ["id", "state", "at"], properties: { id, state: text, at: { type: "number" } } },
    paused: { type: "object", additionalProperties: false, required: ["reason", "at"], properties: { reason: text, at: { type: "number" }, by: text } },
    draftRevision: integer, activeRevision: integer,
  },
};

export const scheduledActionOperations = {
  list: {
    id: "copilot.schedule.list",
    description: "Lists the caller's personal scheduled assistant actions backed by zoned flows, along with active count, organization active limit (default 10), next planned run times, last run state and model availability.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["actions", "activeCount", "limit", "availability"],
      properties: {
        actions: { type: "array", items: actionViewSchema },
        activeCount: integer,
        limit: { type: "integer", minimum: 1 },
        availability: availabilitySchema,
      },
    },
  },
  create: {
    id: "copilot.schedule.create",
    description: "Creates a personal scheduled assistant action backed by an Open Workflow DSL 1.0 flow with a zoned cron schedule and Workspace Agent step, honoring organization agent policies and the per-person active scheduled actions limit (default 10). Over MCP, pass enabled: false to save an inactive draft for the person to turn on.",
    input: {
      type: "object", additionalProperties: false, required: ["name", "prompt", "cron"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120, description: "Short name for the scheduled assistant action." },
        prompt: { type: "string", minLength: 1, maxLength: 4000, description: "The instruction the Workspace Agent executes on each scheduled occurrence." },
        cron: { type: "string", minLength: 5, maxLength: 100, description: "Five-field cron expression in the schedule's IANA time zone (e.g. '0 9 * * 1-5')." },
        timeZone: { ...timeZoneSchema, description: "IANA time zone for the cron expression. Defaults to the caller's time zone." },
        dst: dstPolicySchema,
        expired: expiredPolicy,
        tools: { type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 120 }, description: "Optional list of workspace capability IDs the assistant may use during the scheduled run." },
        enabled: { type: "boolean", description: "Whether to turn the scheduled action on immediately (defaults to true on HTTP/CLI; must be false over MCP so the person enables it)." },
      },
    },
    output: actionViewSchema,
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "description" | "input" | "output">>;

export const scheduledActionEvents: EventDefinition[] = [
  {
    type: "copilot.schedule.changed",
    version: 1,
    resource: "copilot.agent",
    description: "A person created or updated a personal scheduled assistant action backed by a zoned flow.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "action"],
      properties: {
        id: { ...id, description: "The flow ID backing the scheduled assistant action." },
        action: { enum: ["created", "enabled", "paused", "deleted"], description: "What changed on the scheduled assistant action." },
      },
    },
  },
];
