import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_SCOPES } from "@open-workspace/core/decisions";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { POLICY_RESOURCE, POLICY_STATUSES } from "./policy-repository.ts";
import {
  POLICY_EVENTS,
  type AnswerPolicyForDateInput,
  type ApproveAndLockPolicyInput,
  type CreatePolicyDraftInput,
  type MyPoliciesInput,
  type PinPolicyToDecisionInput,
  type PoliciesInForceInput,
  type PoliciesService,
  type RecordPolicyExceptionInput,
  type UpdatePolicyDraftInput,
} from "./policy-service.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * BP84-Lite — Capability & Event Declarations for Policies in Force Lite
 * (DEC-BP-080 to 083, DEC-BP-AT-26 to 29).
 * Served identically over HTTP, MCP, CLI, and Flows.
 */

export const POLICY_CAPABILITIES = {
  createDraft: "decisions.policy.createDraft",
  updateDraft: "decisions.policy.updateDraft",
  approveAndLock: "decisions.policy.approveAndLock",
  inForce: "decisions.policy.inForce",
  mine: "decisions.policy.mine",
  markOpened: "decisions.policy.markOpened",
  get: "decisions.policy.get",
  pinToDecision: "decisions.policy.pinToDecision",
  recordException: "decisions.policy.recordException",
  listPins: "decisions.policy.listPins",
  answerForDate: "decisions.policy.answerForDate",
} as const;

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const dateOrMsProp: JsonSchema = {
  oneOf: [
    { type: "string", minLength: 4, maxLength: 64 },
    { type: "number", minimum: 0 },
  ],
};
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1, maxLength: 200 } };
const anyObject: JsonSchema = { type: "object", additionalProperties: true };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const policyViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "slug",
    "title",
    "category",
    "versionNumber",
    "summary",
    "rulesText",
    "policyLimits",
    "status",
    "ownerUserId",
    "departmentIds",
    "decisionTypeIds",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    slug: idProp,
    title: { type: "string", minLength: 1 },
    category: { type: "string" },
    driveFileId: idProp,
    pinnedFileVersion: { type: "string" },
    versionNumber: { type: "integer", minimum: 1 },
    summary: { type: "string" },
    rulesText: { type: "string" },
    policyLimits: anyObject,
    status: { type: "string", enum: [...POLICY_STATUSES] },
    effectiveFrom: isoProp,
    effectiveUntil: isoProp,
    supersedesPolicyId: idProp,
    ownerUserId: idProp,
    departmentIds: stringList,
    decisionTypeIds: stringList,
    approvedBy: idProp,
    approvedAt: isoProp,
    approvalRequestId: idProp,
    inForceAsOf: { type: "boolean" },
    updatedSinceLastOpened: { type: "boolean" },
    lastSeenVersion: { type: "integer", minimum: 1 },
    createdAt: isoProp,
    updatedAt: isoProp,
  },
};

const policyPinViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "policyId",
    "policyVersionNumber",
    "policyTitle",
    "policyEffectiveFrom",
    "isException",
    "pinnedBy",
    "pinnedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    policyId: idProp,
    policyVersionNumber: { type: "integer", minimum: 1 },
    policyTitle: { type: "string", minLength: 1 },
    policyEffectiveFrom: isoProp,
    pinnedFileVersion: { type: "string" },
    isException: { type: "boolean" },
    exceptionReason: { type: "string" },
    exceptionScope: { type: "string", enum: [...DECISION_SCOPES] },
    exceptionScopeLabel: { type: "string" },
    approvedByUserId: idProp,
    pinnedBy: idProp,
    pinnedAt: isoProp,
  },
};

const policyCitationSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["policyId", "slug", "title", "versionNumber", "effectiveFrom"],
  properties: {
    policyId: idProp,
    slug: idProp,
    title: { type: "string" },
    versionNumber: { type: "integer", minimum: 1 },
    effectiveFrom: isoProp,
    effectiveUntil: isoProp,
    driveFileId: idProp,
    pinnedFileVersion: { type: "string" },
    matchedClause: { type: "string" },
    matchedLimits: anyObject,
  },
};

export const decisionPolicyEvents: EventDefinition[] = [
  {
    type: POLICY_EVENTS.policyApproved,
    version: 1,
    resource: POLICY_RESOURCE,
    description: "An organization or department policy version was approved, locked as immutable, and scheduled or placed in force as of its effectiveFrom date.",
    data: eventObj(
      {
        policyId: { type: "string", description: "Locked policy version id." },
        slug: { type: "string", description: "Stable policy slug across versions." },
        title: { type: "string", description: "Policy title." },
        versionNumber: { type: "integer", minimum: 1, description: "Monotonic policy version number." },
        effectiveFrom: { type: "string", description: "ISO-8601 timestamp when this version enters force." },
        supersedesPolicyId: { type: "string", description: "Prior locked policy version id superseded by this version." },
        driveFileId: { type: "string", description: "Optional linked Drive file id tagged as Policy." },
        pinnedFileVersion: { type: "string", description: "Pinned Drive file revision." },
        departmentIds: { type: "array", items: { type: "string" }, description: "Department scope (empty means org-wide)." },
        approvedBy: { type: "string", description: "Administrator or policy owner who approved and locked the version." },
      },
      ["policyId", "slug", "title", "versionNumber", "effectiveFrom", "departmentIds", "approvedBy"],
    ),
  },
  {
    type: POLICY_EVENTS.policyPinned,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "An approved locked policy version in force was pinned onto a working decision, recording its exact version and effective date.",
    data: eventObj(
      {
        pinId: { type: "string", description: "Policy pin record id." },
        decisionId: { type: "string", description: "Decision id." },
        policyId: { type: "string", description: "Pinned policy version id." },
        policySlug: { type: "string", description: "Pinned policy slug." },
        policyVersionNumber: { type: "integer", minimum: 1, description: "Pinned policy version number." },
        policyEffectiveFrom: { type: "string", description: "Effective date of the pinned policy version." },
        isException: { type: "boolean", description: "Whether this pin also records a policy exception." },
        exceptionScope: { type: "string", enum: [...DECISION_SCOPES], description: "Exception scope when isException is true." },
        pinnedBy: { type: "string", description: "User id who pinned the policy version." },
      },
      ["pinId", "decisionId", "policyId", "policySlug", "policyVersionNumber", "policyEffectiveFrom", "isException", "pinnedBy"],
    ),
  },
  {
    type: POLICY_EVENTS.policyExceptionRecorded,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "An explicit above-limit policy exception (such as one-off: this case only) was recorded against an in-force policy version on a working decision.",
    data: eventObj(
      {
        pinId: { type: "string", description: "Policy pin and exception record id." },
        decisionId: { type: "string", description: "Decision id." },
        policyId: { type: "string", description: "Policy version id for which the exception was granted." },
        policySlug: { type: "string", description: "Policy slug." },
        policyVersionNumber: { type: "integer", minimum: 1, description: "Policy version number." },
        exceptionScope: { type: "string", enum: [...DECISION_SCOPES], description: "Exception scope (defaults to this_case_only)." },
        exceptionScopeLabel: { type: "string", description: "Human-readable label such as 'one-off: this case only'." },
        exceptionReason: { type: "string", description: "Rationale explaining why the exception was approved." },
        approvedByUserId: { type: "string", description: "User id who approved the exception." },
      },
      ["pinId", "decisionId", "policyId", "policySlug", "policyVersionNumber", "exceptionScope", "exceptionScopeLabel", "exceptionReason", "approvedByUserId"],
    ),
  },
];

export function createDecisionPolicyCapabilities(options: {
  policyService: PoliciesService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { policyService, memberAvailability } = options;

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    run: run as Capability["run"],
  });

  return [
    define<CreatePolicyDraftInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.createDraft,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "create", resource: POLICY_RESOURCE }],
        description: "Creates a new draft policy version optionally linked to a Drive file tagged Policy after verifying live Drive file read and edit access. Draft policies are never in force until approved and locked.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["title", "rulesText"],
          properties: {
            slug: idProp,
            title: { type: "string", minLength: 1, maxLength: 300 },
            category: { type: "string", maxLength: 120 },
            driveFileId: idProp,
            pinnedFileVersion: { type: "string", maxLength: 120 },
            summary: { type: "string", maxLength: 2000 },
            rulesText: { type: "string", minLength: 1, maxLength: 20000 },
            policyLimits: anyObject,
            effectiveFrom: dateOrMsProp,
            supersedesPolicyId: idProp,
            departmentIds: stringList,
            decisionTypeIds: stringList,
            approvalRequestId: idProp,
          },
        },
        output: policyViewSchema,
      },
      (input, context) => policyService.createDraft(context, input),
    ),

    define<UpdatePolicyDraftInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.updateDraft,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: POLICY_RESOURCE, target: "policyId" }],
        description: "Updates editable fields on an unapproved draft policy version. Refuses with conflict on any approved locked policy version because locked versions are immutable and require a superseding version.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["policyId"],
          properties: {
            policyId: idProp,
            title: { type: "string", minLength: 1, maxLength: 300 },
            category: { type: "string", maxLength: 120 },
            driveFileId: { type: ["string", "null"], maxLength: 200 },
            pinnedFileVersion: { type: ["string", "null"], maxLength: 120 },
            summary: { type: "string", maxLength: 2000 },
            rulesText: { type: "string", minLength: 1, maxLength: 20000 },
            policyLimits: anyObject,
            effectiveFrom: {
              oneOf: [
                { type: "string", minLength: 4, maxLength: 64 },
                { type: "number", minimum: 0 },
                { type: "null" },
              ],
            },
            departmentIds: stringList,
            decisionTypeIds: stringList,
          },
        },
        output: policyViewSchema,
      },
      (input, context) => policyService.updateDraft(context, input),
    ),

    define<ApproveAndLockPolicyInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.approveAndLock,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "approve", resource: POLICY_RESOURCE, target: "policyId" }],
        description: "Approves and locks a draft policy version as immutable with an effectiveFrom date, emits bitemporal knowledge facts closing any prior version at effectiveFrom, and notifies applicable members when a new version takes effect.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["policyId"],
          properties: {
            policyId: idProp,
            effectiveFrom: dateOrMsProp,
            pinnedFileVersion: { type: "string", maxLength: 120 },
            approvalRequestId: idProp,
            notifyApplicable: { type: "boolean" },
          },
        },
        output: policyViewSchema,
      },
      (input, context) => policyService.approveAndLock(context, input),
    ),

    define<PoliciesInForceInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.inForce,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: POLICY_RESOURCE }],
        description: "Resolves approved locked policies in force as of an optional date (default now), strictly respecting effectiveFrom and effectiveUntil boundaries and caller department visibility so future versions never appear before effectiveFrom.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            asOf: dateOrMsProp,
            slug: idProp,
            departmentId: idProp,
            decisionTypeId: idProp,
            query: { type: "string", maxLength: 400 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["asOf", "policies"],
          properties: {
            asOf: isoProp,
            policies: { type: "array", items: policyViewSchema },
          },
        },
      },
      (input, context) => policyService.inForce(context, input),
    ),

    define<MyPoliciesInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.mine,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: POLICY_RESOURCE }],
        description: "Lists active in-force policies applicable to the signed-in caller's organization and department memberships, excluding policies scoped only to other departments, and flagging policies updated since the caller last opened them.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            asOf: dateOrMsProp,
            query: { type: "string", maxLength: 400 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["asOf", "policies"],
          properties: {
            asOf: isoProp,
            policies: { type: "array", items: policyViewSchema },
          },
        },
      },
      (input, context) => policyService.mine(context, input),
    ),

    define<{ policyId: string }>(
      {
        ...base,
        id: POLICY_CAPABILITIES.markOpened,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "read", resource: POLICY_RESOURCE, target: "policyId" }],
        description: "Records that the caller opened a readable policy version so My policies clears the Updated indicator until a newer version comes into force.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["policyId"],
          properties: {
            policyId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["policy", "lastSeenVersion"],
          properties: {
            policy: policyViewSchema,
            lastSeenVersion: { type: "integer", minimum: 1 },
          },
        },
      },
      (input, context) => policyService.markOpened(context, input.policyId),
    ),

    define<{ policyId: string }>(
      {
        ...base,
        id: POLICY_CAPABILITIES.get,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: POLICY_RESOURCE, target: "policyId" }],
        description: "Reads one workspace policy version by id after verifying caller organization and department visibility, refusing unauthorized department-scoped policies without existence leakage.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["policyId"],
          properties: {
            policyId: idProp,
          },
        },
        output: policyViewSchema,
      },
      (input, context) => policyService.getPolicy(context, input.policyId),
    ),

    define<PinPolicyToDecisionInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.pinToDecision,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Pins an approved in-force policy version onto a working decision after verifying decision edit access and policy read access, optionally tagging an explicit one-off policy exception.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            policyId: idProp,
            policySlug: idProp,
            asOf: dateOrMsProp,
            isException: { type: "boolean" },
            exceptionReason: { type: "string", maxLength: 2000 },
            exceptionScope: { type: "string", enum: [...DECISION_SCOPES] },
            approvedByUserId: idProp,
          },
        },
        output: policyPinViewSchema,
      },
      (input, context) => policyService.pinToDecision(context, input),
    ),

    define<RecordPolicyExceptionInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.recordException,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Records an above-limit exception against an in-force policy version on a working decision, pinning that exact version and tagging the exception scope (defaulting to this_case_only, one-off: this case only).",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "reason"],
          properties: {
            decisionId: idProp,
            policyId: idProp,
            policySlug: idProp,
            asOf: dateOrMsProp,
            reason: { type: "string", minLength: 1, maxLength: 2000 },
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            approvedByUserId: idProp,
          },
        },
        output: policyPinViewSchema,
      },
      (input, context) => policyService.recordException(context, input),
    ),

    define<{ decisionId: string }>(
      {
        ...base,
        id: POLICY_CAPABILITIES.listPins,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Lists pinned policy versions and recorded policy exceptions attached to a readable working decision, filtering out any policy restricted from the caller's department.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["pins"],
          properties: {
            pins: { type: "array", items: policyPinViewSchema },
          },
        },
      },
      async (input, context) => ({ pins: await policyService.listPins(context, input.decisionId) }),
    ),

    define<AnswerPolicyForDateInput>(
      {
        ...base,
        id: POLICY_CAPABILITIES.answerForDate,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: POLICY_RESOURCE }],
        description: "Answers a policy question strictly from the readable policy version in force on the requested asOf date, citing exact policy version, effectiveFrom date, file revision, and matching rule clauses without requiring any model.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 1, maxLength: 1000 },
            asOf: dateOrMsProp,
            slug: idProp,
            departmentId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["asOf", "answered", "answer", "citations", "bitemporalFactIds"],
          properties: {
            asOf: isoProp,
            answered: { type: "boolean" },
            answer: { type: "string" },
            policy: policyViewSchema,
            citations: { type: "array", items: policyCitationSchema },
            bitemporalFactIds: stringList,
          },
        },
      },
      (input, context) => policyService.answerForDate(context, input),
    ),
  ];
}
