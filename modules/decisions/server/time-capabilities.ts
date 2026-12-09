import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_STATES,
  decisionActionSchema,
} from "@open-workspace/core/decisions";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { DECISION_RESOURCE } from "./service.ts";
import {
  DECISION_TIME_EVENTS,
  type CheckDueInput,
  type DecisionTimeService,
  type GetDecisionTimeInput,
  type LinkTaskInput,
  type SetDecisionTimeInput,
} from "./time-service.ts";

/*
 * BP83-Lite — Capabilities & Events for Lightweight Time in Decisions:
 *   - decisions.time.set
 *   - decisions.time.get
 *   - decisions.time.checkDue
 *   - decisions.time.linkTask
 *
 * Served identically across HTTP, MCP, CLI, and Flows; works 100% with ZERO model configured (P.3).
 */

export const DECISION_TIME_CAPABILITIES = {
  set: "decisions.time.set",
  get: "decisions.time.get",
  checkDue: "decisions.time.checkDue",
  linkTask: "decisions.time.linkTask",
} as const;

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const nullableIsoProp: JsonSchema = { anyOf: [isoProp, { type: "null" }] };
const nullableIdProp: JsonSchema = { anyOf: [idProp, { type: "null" }] };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const linkedDecisionTaskSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "actionId",
    "taskId",
    "title",
    "state",
    "completed",
    "overdue",
    "actionStatus",
    "linkedAt",
    "linkedBy",
    "readable",
  ],
  properties: {
    actionId: idProp,
    taskId: idProp,
    title: { type: "string" },
    state: { type: "string", enum: ["pending", "open", "done", "dismissed", "unknown"] },
    completed: { type: "boolean" },
    overdue: { type: "boolean" },
    dueDate: { type: "string" },
    dueAt: isoProp,
    actionStatus: { type: "string", enum: ["pending", "running", "waiting", "done", "failed", "cancelled", "unknown"] },
    linkedAt: isoProp,
    linkedBy: idProp,
    readable: { type: "boolean" },
  },
};

const decisionTimeViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "decisionId",
    "workspaceId",
    "state",
    "elevateToP0Hours",
    "deadlineImminent",
    "renewalLeadDays",
    "inForce",
    "validityStatus",
    "linkedTasks",
  ],
  properties: {
    decisionId: idProp,
    workspaceId: idProp,
    state: { type: "string", enum: [...DECISION_STATES] },
    deadlineAt: isoProp,
    earliestOptionClosesAt: isoProp,
    earliestClosingOptionId: idProp,
    earliestClosingOptionTitle: { type: "string" },
    effectiveDeadlineAt: isoProp,
    effectiveDeadlineSource: { type: "string", enum: ["decision", "option"] },
    elevateToP0Hours: { type: "integer", minimum: 0, maximum: 720 },
    deadlineImminent: { type: "boolean" },
    effectiveFrom: isoProp,
    effectiveUntil: isoProp,
    renewalLeadDays: { type: "integer", minimum: 0, maximum: 365 },
    supersedesDecisionId: idProp,
    supersedesDecisionQuestion: { type: "string" },
    supersededByDecisionId: idProp,
    supersededByDecisionQuestion: { type: "string" },
    inForce: { type: "boolean" },
    validityStatus: {
      type: "string",
      enum: ["unspecified", "upcoming", "in_force", "lapsing_soon", "expired", "superseded"],
    },
    deadlineAlertSentAt: isoProp,
    renewalAlertSentAt: isoProp,
    linkedTasks: { type: "array", items: linkedDecisionTaskSchema },
    updatedAt: isoProp,
    updatedBy: idProp,
  },
};

const deadlineElevatedEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "decisionId",
    "question",
    "effectiveDeadlineAt",
    "effectiveDeadlineSource",
    "elevateToP0Hours",
    "recipientIds",
    "attentionLevel",
    "attentionItemId",
  ],
  properties: {
    decisionId: idProp,
    question: { type: "string" },
    effectiveDeadlineAt: isoProp,
    effectiveDeadlineSource: { type: "string", enum: ["decision", "option"] },
    earliestClosingOptionId: idProp,
    earliestClosingOptionTitle: { type: "string" },
    deadlineAt: isoProp,
    earliestOptionClosesAt: isoProp,
    elevateToP0Hours: { type: "integer", minimum: 0 },
    recipientIds: { type: "array", items: idProp },
    attentionLevel: { type: "string", enum: ["P0"] },
    attentionItemId: idProp,
  },
};

const validityLapsingEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "decisionId",
    "question",
    "ownerId",
    "effectiveUntil",
    "renewalLeadDays",
    "attentionLevel",
    "attentionItemId",
  ],
  properties: {
    decisionId: idProp,
    question: { type: "string" },
    ownerId: idProp,
    effectiveUntil: isoProp,
    renewalLeadDays: { type: "integer", minimum: 0 },
    attentionLevel: { type: "string", enum: ["P2"] },
    attentionItemId: idProp,
  },
};

export const decisionTimeEvents: EventDefinition[] = [
  {
    type: DECISION_TIME_EVENTS.updated,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision's deadline, pre-deadline elevation threshold, validity window, or supersession link was updated.",
    data: eventObj(
      {
        decisionId: { type: "string", description: "Decision id." },
        deadlineAt: { type: "string", description: "Explicit decision deadline (ISO-8601)." },
        earliestOptionClosesAt: { type: "string", description: "Earliest closing time across the decision's options (ISO-8601)." },
        effectiveDeadlineAt: { type: "string", description: "Resolved effective deadline: min(deadlineAt, earliestOptionClosesAt)." },
        effectiveDeadlineSource: { type: "string", enum: ["decision", "option"] },
        elevateToP0Hours: { type: "integer", minimum: 0 },
        effectiveFrom: { type: "string", description: "Start of decision validity window (ISO-8601)." },
        effectiveUntil: { type: "string", description: "End of decision validity window (ISO-8601)." },
        renewalLeadDays: { type: "integer", minimum: 0 },
        supersedesDecisionId: { type: "string", description: "Prior decision superseded by this decision." },
      },
      ["decisionId", "elevateToP0Hours", "renewalLeadDays"],
    ),
  },
  {
    type: DECISION_TIME_EVENTS.deadlineElevated,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "An open or ready decision entered its pre-deadline elevation window and was elevated to a P0 Part K attention item for its deciders.",
    data: eventObj(
      {
        decisionId: { type: "string", description: "Decision id." },
        effectiveDeadlineAt: { type: "string", description: "Resolved effective deadline (ISO-8601)." },
        effectiveDeadlineSource: { type: "string", enum: ["decision", "option"] },
        earliestClosingOptionId: { type: "string" },
        earliestClosingOptionTitle: { type: "string" },
        deadlineAt: { type: "string" },
        earliestOptionClosesAt: { type: "string" },
        elevateToP0Hours: { type: "integer", minimum: 0 },
        recipientIds: { type: "array", items: { type: "string" } },
        attentionLevel: { type: "string", enum: ["P0"] },
        attentionItemId: { type: "string" },
      },
      ["decisionId", "effectiveDeadlineAt", "effectiveDeadlineSource", "elevateToP0Hours", "recipientIds", "attentionLevel", "attentionItemId"],
    ),
  },
  {
    type: DECISION_TIME_EVENTS.validityLapsing,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decided decision approached its effectiveUntil expiry without a superseding decision and delivered a P2 advance renewal notice to its owner.",
    data: eventObj(
      {
        decisionId: { type: "string", description: "Decision id." },
        ownerId: { type: "string", description: "Decision owner receiving the renewal notice." },
        effectiveUntil: { type: "string", description: "Validity end timestamp (ISO-8601)." },
        renewalLeadDays: { type: "integer", minimum: 0 },
        attentionLevel: { type: "string", enum: ["P2"] },
        attentionItemId: { type: "string" },
      },
      ["decisionId", "ownerId", "effectiveUntil", "renewalLeadDays", "attentionLevel", "attentionItemId"],
    ),
  },
];

export function createDecisionTimeCapabilities(options: {
  timeService: DecisionTimeService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { timeService, memberAvailability } = options;
  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    run: run as Capability["run"],
  });

  return [
    define<SetDecisionTimeInput>(
      {
        ...base,
        id: DECISION_TIME_CAPABILITIES.set,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Sets a decision's deadline, pre-deadline P0 elevation lead hours, validity window (effectiveFrom/effectiveUntil), renewal lead days, and optional supersedesDecisionId (enforcing same-workspace read rights and preventing supersession cycles).",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            deadlineAt: nullableIsoProp,
            elevateToP0Hours: { type: "integer", minimum: 0, maximum: 720 },
            effectiveFrom: nullableIsoProp,
            effectiveUntil: nullableIsoProp,
            renewalLeadDays: { type: "integer", minimum: 0, maximum: 365 },
            supersedesDecisionId: nullableIdProp,
          },
        },
        output: decisionTimeViewSchema,
      },
      (input, context) => timeService.setTime(context, input),
    ),

    define<GetDecisionTimeInput>(
      {
        ...base,
        id: DECISION_TIME_CAPABILITIES.get,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Reads a decision's resolved time metadata — effective deadline (min of decision deadline and earliest option closing time), validity window, supersession links, and linked todos — enforcing participant-only decision read rights.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            asOf: isoProp,
          },
        },
        output: decisionTimeViewSchema,
      },
      (input, context) => timeService.getTime(context, input),
    ),

    define<CheckDueInput>(
      {
        ...base,
        id: DECISION_TIME_CAPABILITIES.checkDue,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE }],
        description:
          "Evaluates open/ready decisions approaching their effective deadline (min of decision deadline and earliest option closing time) to atomically elevate deciders' Part K attention to P0, and decided decisions approaching effectiveUntil without supersession to send one P2 advance renewal notice to the owner.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionId: idProp,
            asOf: isoProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["asOf", "evaluatedCount", "deadlineElevated", "validityLapsing", "skippedCount"],
          properties: {
            asOf: isoProp,
            evaluatedCount: { type: "integer", minimum: 0 },
            deadlineElevated: { type: "array", items: deadlineElevatedEntrySchema },
            validityLapsing: { type: "array", items: validityLapsingEntrySchema },
            skippedCount: { type: "integer", minimum: 0 },
          },
        },
      },
      (input, context) => timeService.checkDue(context, input),
    ),

    define<LinkTaskInput>(
      {
        ...base,
        id: DECISION_TIME_CAPABILITIES.linkTask,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [
          { act: "edit", resource: DECISION_RESOURCE, target: "decisionId" },
          { act: "read", resource: "todos.todo", target: "taskId" },
        ],
        description:
          "Links an existing workspace to-do task (modules/todos) as a carrying-out action on a decision after verifying caller edit rights on the decision and live read rights on the task. Works without any AI model configured.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "taskId"],
          properties: {
            decisionId: idProp,
            taskId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "action", "task", "alreadyLinked"],
          properties: {
            decisionId: idProp,
            action: decisionActionSchema,
            task: linkedDecisionTaskSchema,
            alreadyLinked: { type: "boolean" },
          },
        },
      },
      (input, context) => timeService.linkTask(context, input),
    ),
  ];
}
