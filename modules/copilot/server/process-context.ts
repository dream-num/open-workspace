import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ProcessContextRequest, ProcessContextResult } from "@open-workspace/core/process-standards";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProcessContextPort } from "@open-workspace/server-core/process-standards";

/*
 * Y.10 — Process Context & Confirmed-Success Examples for the Secretary (`BP80`; `XSY-BP-010`).
 *
 * Exposes `copilot.process.context` across HTTP, MCP, CLI, and Flows:
 *   - Works 100% deterministically with ZERO training and ZERO AI model configured (`P.3`).
 *   - Returns the catalogued process's usual path, current step, typical next steps, and typical roles
 *     (never exposing unauthorized personal details).
 *   - Supplies rights-filtered similar past cases that ended strictly in `completed_in_business_terms` (`Y.9`)
 *     as in-context examples, strictly excluding `unknown` and failed cases and enforcing live read rights
 *     on any referenced workspace decision or restricted case.
 */

const stepSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "app", "transitionsTo"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    app: { type: "string" },
    role: { type: "string" },
    transitionsTo: { type: "array", items: { type: "string" } },
  },
};

const exampleCaseSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["caseId", "caseKey", "source", "outcomeStatus", "summary", "steps", "roles", "similarityScore"],
  properties: {
    caseId: { type: "string" },
    caseKey: { type: "string" },
    source: { type: "string", enum: ["imported", "workspace_decision"] },
    outcomeStatus: { type: "string", const: "completed_in_business_terms" },
    summary: { type: "string" },
    steps: { type: "array", items: { type: "string" } },
    roles: { type: "array", items: { type: "string" } },
    startedAt: { type: "string" },
    endedAt: { type: "string" },
    durationMs: { type: "integer", minimum: 0 },
    decisionId: { type: "string" },
    similarityScore: { type: "number" },
  },
};

export async function lookupProcessContext(
  context: ExecutionContext,
  port: ProcessContextPort | undefined,
  input: ProcessContextRequest,
): Promise<ProcessContextResult> {
  if (!port) {
    return {
      matched: false,
      usualPath: [],
      typicalNextSteps: [],
      typicalRoles: [],
      similarSuccessfulCases: [],
      excludedNonConfirmedCount: 0,
      excludedUnauthorizedCount: 0,
      guidance: "Process catalog service is not loaded in this workspace.",
      modelRequired: false,
    };
  }
  return port.getProcessContext(context, input);
}

export function processContextCapabilities(
  processContextPort: () => ProcessContextPort | undefined,
): Capability[] {
  const definition: CapabilityDefinition = {
    id: "copilot.process.context",
    version: 1,
    module: "copilot",
    kind: "query",
    effect: "none",
    idempotent: true,
    execution: "inline",
    openWorld: false,
    channels: ["http", "mcp", "cli", "automation"],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "models.process" }],
    description: "Returns a catalogued process's usual path, current step, typical next steps, typical roles, and rights-filtered similar past cases that ended strictly in completed_in_business_terms (excluding unknown/failed cases and unreadable private decisions). Works deterministically with zero training and without any AI model configured.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        processId: { type: "string", minLength: 1, maxLength: 200, description: "Catalogued process ID or slug." },
        processSlug: { type: "string", minLength: 1, maxLength: 200, description: "Catalogued process slug." },
        query: { type: "string", minLength: 1, maxLength: 500, description: "Free-text description of the work or process to match." },
        currentStep: { type: "string", minLength: 1, maxLength: 200, description: "Current step ID or name to derive typical next steps." },
        departmentId: { type: "string", minLength: 1, maxLength: 200, description: "Optional department scope filter." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum number of confirmed-success past cases to return." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: [
        "matched",
        "usualPath",
        "typicalNextSteps",
        "typicalRoles",
        "similarSuccessfulCases",
        "excludedNonConfirmedCount",
        "excludedUnauthorizedCount",
        "guidance",
        "modelRequired",
      ],
      properties: {
        matched: { type: "boolean" },
        process: {
          type: "object",
          additionalProperties: false,
          required: ["id", "slug", "name", "sourceKind"],
          properties: {
            id: { type: "string" },
            slug: { type: "string" },
            name: { type: "string" },
            sourceKind: { type: "string", enum: ["discovered", "declared"] },
          },
        },
        usualPath: { type: "array", items: stepSummarySchema },
        currentStep: stepSummarySchema,
        typicalNextSteps: { type: "array", items: stepSummarySchema },
        typicalRoles: { type: "array", items: { type: "string" } },
        similarSuccessfulCases: { type: "array", items: exampleCaseSchema },
        excludedNonConfirmedCount: { type: "integer", minimum: 0 },
        excludedUnauthorizedCount: { type: "integer", minimum: 0 },
        guidance: { type: "string" },
        modelRequired: { type: "boolean", const: false },
      },
    },
  };

  return [
    {
      definition,
      availability: (context) =>
        context.role === "guest"
          ? { state: "unsupported", reason: "Guests cannot query organization process context." }
          : { state: "ready" },
      run: ((input: ProcessContextRequest, context: ExecutionContext) =>
        lookupProcessContext(context, processContextPort(), input ?? {})) as Capability["run"],
    },
  ];
}
