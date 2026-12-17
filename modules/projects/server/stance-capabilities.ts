import { pinnedAnchorSchema, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_CAPABILITIES, QUICK_STANCE_KINDS, type QuickStanceKind } from "@open-workspace/core/project-records";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { DECISION_RESOURCE } from "./service.ts";
import { STANCE_PROPOSAL_SOURCE_KINDS, type StanceProposalSourceKind } from "./stance-repository.ts";
import { STANCE_EVENTS, type DecisionStanceService } from "./stance-service.ts";

/*
 * BP90 — Decision Stances capability & event definitions (Z.17 E.15, DEC-BP-115, DEC-AT-117).
 * Served identically over HTTP, MCP, CLI, and Flows, 100% model-free.
 */

export const DECISION_STANCE_CAPABILITIES = {
  propose: "projects.stance.propose",
  set: DECISION_CAPABILITIES.stanceSet,
  withdraw: DECISION_CAPABILITIES.stanceWithdraw,
  list: "projects.stance.list",
  measures: "projects.stance.measures",
} as const;

const base = { version: 1, module: "projects", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const deciderInfoSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "name"],
  properties: {
    userId: idProp,
    name: { type: "string" },
  },
};

const stanceProposalViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "optionId",
    "optionVersion",
    "sourceKind",
    "sourceId",
    "anchor",
    "proposedBy",
    "proposedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    decisionQuestion: { type: "string" },
    optionId: idProp,
    optionTitle: { type: "string" },
    optionVersion: { type: "integer", minimum: 1 },
    sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
    sourceId: idProp,
    anchor: pinnedAnchorSchema,
    proposedBy: idProp,
    proposedByName: { type: "string" },
    proposedAt: isoProp,
    sourcePlatform: { type: "string" },
    remindedConsultedIds: stringList,
  },
};

const stanceViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "optionId",
    "optionVersion",
    "userId",
    "stance",
    "anchor",
    "assertion",
    "validFrom",
    "recordedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    proposalId: idProp,
    optionId: idProp,
    optionVersion: { type: "integer", minimum: 1 },
    userId: idProp,
    userName: { type: "string" },
    stance: { type: "string", enum: [...QUICK_STANCE_KINDS] },
    conditionText: { type: "string" },
    questionText: { type: "string" },
    anchor: pinnedAnchorSchema,
    assertion: { type: "string", const: "stated" },
    setByAgentId: { type: "string" },
    onBehalfOfUserId: { type: "string" },
    sourcePlatform: { type: "string" },
    validFrom: isoProp,
    validTo: isoProp,
    recordedAt: isoProp,
    supersededAt: isoProp,
    supersededById: idProp,
  },
};

export const decisionStanceEvents: EventDefinition[] = [
  {
    type: STANCE_EVENTS.proposed,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A Chat message, Office comment, Minutes item, or external chat message was linked as a proposal for a decision option version and consulted people were notified once.",
    data: eventObj(
      {
        proposalId: { type: "string", description: "Linked stance proposal id." },
        decisionId: { type: "string", description: "Target decision id." },
        optionId: { type: "string", description: "Target option id." },
        optionVersion: { type: "integer", minimum: 1, description: "Pinned option version number." },
        sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
        sourceId: { type: "string", description: "Source message, comment, or minutes item identifier." },
        proposedBy: { type: "string", description: "User id who marked the item as a proposal." },
        remindedConsultedIds: { type: "array", items: { type: "string" }, description: "Consulted user ids sent a single Part K attention item." },
      },
      ["proposalId", "decisionId", "optionId", "optionVersion", "sourceKind", "sourceId", "proposedBy", "remindedConsultedIds"],
    ),
  },
  {
    type: STANCE_EVENTS.set,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A person (or their explicitly delegated agent) recorded a stated non-voting stance on a decision option version; any prior active stance was closed bitemporally.",
    data: eventObj(
      {
        stanceId: { type: "string", description: "New stance record id." },
        decisionId: { type: "string", description: "Target decision id." },
        optionId: { type: "string", description: "Target option id." },
        optionVersion: { type: "integer", minimum: 1, description: "Target option version." },
        userId: { type: "string", description: "Person whose stance was recorded." },
        stance: { type: "string", enum: [...QUICK_STANCE_KINDS] },
        assertion: { type: "string", const: "stated" },
        proposalId: { type: "string", description: "Optional linked proposal id." },
        setByAgentId: { type: "string", description: "Agent id when recorded by a delegated agent." },
        onBehalfOfUserId: { type: "string", description: "Delegating user id when recorded by an agent." },
        sourcePlatform: { type: "string", description: "Source platform such as slack, feishu, or workspace." },
        supersededStanceIds: { type: "array", items: { type: "string" }, description: "Prior active stance ids closed bitemporally." },
      },
      ["stanceId", "decisionId", "optionId", "optionVersion", "userId", "stance", "assertion", "supersededStanceIds"],
    ),
  },
  {
    type: STANCE_EVENTS.withdrawn,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A person (or their explicitly delegated agent) withdrew their active stance on a decision option version while preserving bitemporal history.",
    data: eventObj(
      {
        decisionId: { type: "string", description: "Target decision id." },
        optionId: { type: "string", description: "Target option id." },
        optionVersion: { type: "integer", minimum: 1, description: "Optional option version withdrawn." },
        userId: { type: "string", description: "Person whose active stance was withdrawn." },
        withdrawnStanceIds: { type: "array", items: { type: "string" }, description: "Stance ids closed bitemporally." },
      },
      ["decisionId", "optionId", "userId", "withdrawnStanceIds"],
    ),
  },
];

export function createDecisionStanceCapabilities(
  stanceService: DecisionStanceService,
  memberAvailability: (context: ExecutionContext) => Availability,
): Capability[] {
  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    run: run as Capability["run"],
  });

  return [
    define<{
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      sourceKind: StanceProposalSourceKind;
      sourceId: string;
      anchor: PinnedAnchor;
      sourcePlatform?: string;
    }>(
      {
        ...base,
        id: DECISION_STANCE_CAPABILITIES.propose,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Marks a Chat message, Office comment, Minutes item, or external chat post as a linked proposal for a specific decision option version. Allowed only for the source author or decision owner; notifies each consulted person at most once via a Part K attention item.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId", "sourceKind", "sourceId", "anchor"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
            sourceId: idProp,
            anchor: pinnedAnchorSchema,
            sourcePlatform: { type: "string", maxLength: 80 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["proposal", "deciders", "deciderNotice"],
          properties: {
            proposal: stanceProposalViewSchema,
            deciders: { type: "array", items: deciderInfoSchema },
            deciderNotice: { type: "string" },
          },
        },
      },
      (input, context) => stanceService.proposeStance(context, input),
    ),

    define<{
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      stance: QuickStanceKind;
      conditionText?: string;
      questionText?: string;
      anchor?: PinnedAnchor;
      proposalId?: string;
      sourcePlatform?: string;
      onBehalfOfUserId?: string;
    }>(
      {
        ...base,
        id: DECISION_STANCE_CAPABILITIES.set,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "respond", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Records a stated non-voting stance (agree, disagree, agree_with_conditions with required conditionText, or question with required questionText) on an exact decision option version. Bitemporally supersedes any prior active stance by the same person without changing decision state; agents require an active delegation.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId", "stance"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            stance: { type: "string", enum: [...QUICK_STANCE_KINDS] },
            conditionText: { type: "string", minLength: 1, maxLength: 1000 },
            questionText: { type: "string", minLength: 1, maxLength: 1000 },
            anchor: pinnedAnchorSchema,
            proposalId: idProp,
            sourcePlatform: { type: "string", maxLength: 80 },
            onBehalfOfUserId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["stance", "supersededStanceIds", "deciders", "deciderNotice"],
          properties: {
            stance: stanceViewSchema,
            supersededStanceIds: stringList,
            deciders: { type: "array", items: deciderInfoSchema },
            deciderNotice: { type: "string" },
          },
        },
      },
      (input, context) => stanceService.setStance(context, input),
    ),

    define<{
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      onBehalfOfUserId?: string;
    }>(
      {
        ...base,
        id: DECISION_STANCE_CAPABILITIES.withdraw,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "respond", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Bitemporally withdraws the caller's active stance on a decision option (or specific option version), closing validTo and supersededAt while keeping full historical stance records intact.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            onBehalfOfUserId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["withdrawn", "withdrawnStanceIds"],
          properties: {
            withdrawn: { type: "boolean" },
            withdrawnStanceIds: stringList,
          },
        },
      },
      (input, context) => stanceService.withdrawStance(context, input),
    ),

    define<{
      decisionId?: string;
      sourceKind?: StanceProposalSourceKind;
      sourceId?: string;
      optionId?: string;
      optionVersion?: number;
      includeHistory?: boolean;
    }>(
      {
        ...base,
        id: DECISION_STANCE_CAPABILITIES.list,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE }],
        description:
          "Reads linked proposals, current stated stances, optional bitemporal history, and the resolved non-voting decider notice strictly scoped to one decisionId or one (sourceKind, sourceId) proposal. Enforces dual read access on both decision and proposal source.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionId: idProp,
            sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
            sourceId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            includeHistory: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["proposals", "stances", "deciders", "deciderNotice"],
          properties: {
            decisionId: idProp,
            decisionState: { type: "string" },
            proposals: { type: "array", items: stanceProposalViewSchema },
            stances: { type: "array", items: stanceViewSchema },
            history: { type: "array", items: stanceViewSchema },
            deciders: { type: "array", items: deciderInfoSchema },
            deciderNotice: { type: "string" },
          },
        },
      },
      (input, context) => stanceService.listStances(context, input),
    ),

    define<{
      from?: string;
      to?: string;
      decisionTypeId?: string;
      departmentId?: string;
    }>(
      {
        ...base,
        id: DECISION_STANCE_CAPABILITIES.measures,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE }],
        description:
          "Computes workspace-level aggregate stance measures (proposalsWithStancesRate and medianHoursFromProposalToDecision) gated by the S.1 minimum group size threshold. Never exposes per-person counts, user lists, or individual stance scoring.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            from: isoProp,
            to: isoProp,
            decisionTypeId: idProp,
            departmentId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["suppressed", "headcount", "minimumGroupSize"],
          properties: {
            suppressed: { type: "boolean" },
            headcount: { type: "integer", minimum: 0 },
            minimumGroupSize: { type: "integer", minimum: 5 },
            message: { type: "string" },
            totalProposals: { type: "integer", minimum: 0 },
            proposalsWithStances: { type: "integer", minimum: 0 },
            proposalsWithStancesRate: { type: "number", minimum: 0, maximum: 1 },
            decidedProposalsCount: { type: "integer", minimum: 0 },
            medianHoursFromProposalToDecision: { type: ["number", "null"] },
          },
        },
      },
      (input, context) => stanceService.getMeasures(context, input),
    ),
  ];
}
