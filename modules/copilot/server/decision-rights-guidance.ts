import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_REVERSIBILITIES,
  resolvedDecisionRightsSchema,
  type DecisionReversibility,
} from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  DecisionRightsPort,
  DecisionRightsQuery,
  ResolvedDecisionRights,
  ResolvedDecisionRightsPerson,
} from "@open-workspace/server-core/projects";

/*
 * Secretary Routing & Guidance for Draft Decisions (BP74; Part Z.3, Part P.3 Without a model; DEC-BP-021, DEC-BP-AT-04).
 *
 * Uses `DECISION_RIGHTS_PORT.whoDecides` deterministically with ZERO AI models required:
 *   - Routes a draft decision to the resolved decider(s), automatically honoring out-of-office (OOO) delegates.
 *   - Tells members clearly whether they may decide themselves ("You may decide this yourself.") or who is needed
 *     ("This needs <Name/Role> to decide.").
 *   - Surfaces consulted/informed stakeholders and whether an agent is allowed to decide under delegation.
 */

export interface DecisionRoutingGuidance {
  decisionTypeId: string;
  canCallerDecide: boolean;
  guidance: string;
  routeToUserIds: string[];
  routedDeciders: ResolvedDecisionRightsPerson[];
  consultedUserIds: string[];
  informedUserIds: string[];
  oooDelegations: Array<{ originalUserId: string; delegateUserId: string; delegateName?: string }>;
  rights: ResolvedDecisionRights;
}

export async function routeDecisionDraft(
  context: ExecutionContext,
  decisionRights: DecisionRightsPort | undefined,
  query: DecisionRightsQuery,
): Promise<DecisionRoutingGuidance> {
  if (!decisionRights) {
    throw new WorkspaceError("unavailable", "Decision rights service is unavailable.");
  }
  const rights = await decisionRights.whoDecides(context, query);
  const oooDelegations = rights.deciders
    .filter((d): d is ResolvedDecisionRightsPerson & { delegatedFromUserId: string } => Boolean(d.delegatedFromUserId))
    .map((d) => ({
      originalUserId: d.delegatedFromUserId,
      delegateUserId: d.userId,
      ...(d.name ? { delegateName: d.name } : {}),
    }));

  const routeToUserIds = rights.deciders.map((d) => d.userId);
  const consultedUserIds = rights.consulted.map((c) => c.userId);
  const informedUserIds = rights.informed.map((i) => i.userId);

  return {
    decisionTypeId: rights.decisionTypeId,
    canCallerDecide: rights.callerMayDecide,
    guidance: rights.explanation,
    routeToUserIds,
    routedDeciders: rights.deciders,
    consultedUserIds,
    informedUserIds,
    oooDelegations,
    rights,
  };
}

const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const stringList: JsonSchema = { type: "array", items: { type: "string" } };

export function decisionRightsGuidanceCapabilities(
  decisionRights: () => DecisionRightsPort | undefined,
): Capability[] {
  const definition: CapabilityDefinition = {
    id: "copilot.projects.route",
    version: 1,
    module: "copilot",
    kind: "query",
    effect: "none",
    idempotent: true,
    execution: "inline",
    openWorld: false,
    channels: ["http", "mcp", "cli", "automation"],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "authorization.decision_rights" }],
    description: "Routes a draft decision to its resolved deciders (honoring organization roles, approval limits, and out-of-office delegates) and provides deterministic secretary guidance on whether the caller may decide themselves or who is needed, working without any AI model configured.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["decisionTypeId"],
      properties: {
        decisionTypeId: idProp,
        departmentId: { anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "null" }] },
        amount: { type: "number" },
        currency: { type: "string", minLength: 3, maxLength: 10 },
        sensitivityLabelId: { type: "string", minLength: 1, maxLength: 200 },
        reversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
        fields: { type: "object", additionalProperties: true },
        requesterUserId: idProp,
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: [
        "decisionTypeId",
        "canCallerDecide",
        "guidance",
        "routeToUserIds",
        "routedDeciders",
        "consultedUserIds",
        "informedUserIds",
        "oooDelegations",
        "rights",
      ],
      properties: {
        decisionTypeId: idProp,
        canCallerDecide: { type: "boolean" },
        guidance: { type: "string" },
        routeToUserIds: stringList,
        routedDeciders: { type: "array", items: { type: "object", additionalProperties: true } },
        consultedUserIds: stringList,
        informedUserIds: stringList,
        oooDelegations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["originalUserId", "delegateUserId"],
            properties: {
              originalUserId: idProp,
              delegateUserId: idProp,
              delegateName: { type: "string" },
            },
          },
        },
        rights: resolvedDecisionRightsSchema,
      },
    },
  };

  return [
    {
      definition,
      availability: (context) =>
        context.role === "guest" || context.actor.kind === "service"
          ? { state: "unsupported", reason: "Guests and service accounts cannot route member decision drafts." }
          : { state: "ready" },
      run: ((input: {
        decisionTypeId: string;
        departmentId?: string | null;
        amount?: number;
        currency?: string;
        sensitivityLabelId?: string;
        reversibility?: DecisionReversibility;
        fields?: Record<string, unknown>;
        requesterUserId?: string;
      }, context: ExecutionContext) =>
        routeDecisionDraft(context, decisionRights(), input)) as Capability["run"],
    },
  ];
}
