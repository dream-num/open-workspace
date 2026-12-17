import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_STATES, evidenceItemSchema } from "@open-workspace/core/project-records";
import type { EventDefinition } from "@open-workspace/core/event";
import { EVIDENCE_EXTRACTION_CAPABILITIES, EVIDENCE_EXTRACTION_EVENTS } from "@open-workspace/core/knowledge";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DecisionExtractionIntakeService, ExtractionInboxQueryInput } from "./extraction-intake.ts";

/*
 * Decision Extraction Intake Capabilities & Events (BP92; Z.17 E.3, E.7, E.16):
 *   - Capability across HTTP, MCP, CLI, and Flows:
 *       projects.extraction.inbox
 *   - Declared event:
 *       projects.extraction.batched
 */

const DECISION_RESOURCE = "projects.decision";
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

export const decisionExtractionEvents: EventDefinition[] = [
  {
    type: EVIDENCE_EXTRACTION_EVENTS.batched,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "Inferred evidence proposals extracted for one decision were batched into a single Part K attention item for the decision owner.",
    data: eventObj(
      {
        batchId: { type: "string", description: "Batch record id." },
        decisionId: { type: "string", description: "Target decision id." },
        ownerUserId: { type: "string", description: "Decision owner notified by the batched Part K attention item." },
        attentionItemId: { type: "string", description: "Deterministic Part K attention item key for this decision, owner, and batch window." },
        windowKey: { type: "string", description: "Batch window key." },
        proposedEvidenceIds: stringList,
        proposedCount: { type: "integer", minimum: 1 },
        runId: { type: "string", description: "Extraction run id that produced these proposals." },
        batchedAt: { type: "string", description: "ISO-8601 timestamp when batched." },
      },
      [
        "batchId",
        "decisionId",
        "ownerUserId",
        "attentionItemId",
        "windowKey",
        "proposedEvidenceIds",
        "proposedCount",
        "runId",
        "batchedAt",
      ],
    ),
  },
];

const extractionInboxItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "decisionId",
    "decisionQuestion",
    "decisionState",
    "item",
    "redacted",
    "canConfirm",
    "canReject",
    "basis",
  ],
  properties: {
    decisionId: idProp,
    decisionQuestion: { type: "string" },
    decisionState: { type: "string", enum: [...DECISION_STATES] },
    item: evidenceItemSchema,
    redacted: { type: "boolean" },
    redactedReason: { type: "string" },
    canConfirm: { type: "boolean" },
    canReject: { type: "boolean" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    basis: { type: "array", items: { type: "string" } },
    sourceKind: { type: "string" },
    modelUse: { type: "string" },
    modelId: { type: "string" },
    releaseId: { type: "string" },
  },
};

const extractionBatchSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "decisionId",
    "ownerUserId",
    "attentionItemId",
    "windowKey",
    "proposedEvidenceIds",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: idProp,
    decisionId: idProp,
    ownerUserId: idProp,
    attentionItemId: idProp,
    windowKey: idProp,
    proposedEvidenceIds: { type: "array", items: { type: "string" } },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
};

export function buildExtractionCapabilities(options: {
  service: DecisionExtractionIntakeService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { service, memberAvailability } = options;

  const inboxDefinition: CapabilityDefinition = {
    version: 1,
    module: "projects",
    execution: "inline",
    openWorld: false,
    id: EVIDENCE_EXTRACTION_CAPABILITIES.inbox,
    kind: "query",
    effect: "none",
    idempotent: true,
    channels: ["http", "mcp", "cli", "automation"],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DECISION_RESOURCE }],
    description:
      "Lists pending (or resolved) inferred evidence proposals produced by forward-only extraction for one decision or for the signed-in caller, showing each item's basis, confidence, provenance, and live source-rights redaction status so the attributed person can confirm or reject via projects.evidence.confirm.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        decisionId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Optional decision id to filter inferred extraction proposals for one decision.",
        },
        includeResolved: {
          type: "boolean",
          description: "When true, also includes previously confirmed or rejected extraction proposals.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of extraction proposals to return.",
        },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["modelsConfigured", "pendingCount", "items", "batches"],
      properties: {
        modelsConfigured: { type: "boolean" },
        decisionId: idProp,
        pendingCount: { type: "integer", minimum: 0 },
        items: { type: "array", items: extractionInboxItemSchema },
        batches: { type: "array", items: extractionBatchSchema },
      },
    },
  };

  return [
    {
      definition: inboxDefinition,
      availability: memberAvailability,
      run: ((input: ExtractionInboxQueryInput, context: ExecutionContext) =>
        service.listExtractionInbox(context, input)) as Capability["run"],
    },
  ];
}
